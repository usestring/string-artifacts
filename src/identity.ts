import { randomID, randomSecret, sha256Hex } from "./crypto_helpers";
import { assertRestrictionsEnabled, storedRestrictions, type KeyLimits } from "./restrictions";
import { marks, queryIn, statement, type Statement, type Store, type Value } from "./store/store";

export type Principal = {
  id: string;
  kind: "user" | "service" | "agent";
  email: string | null;
  name: string;
  /** The organization from the person's last sign-in, or the one an agent acts in; services have none. */
  organization_id: string | null;
  created_at: string;
  disabled_at: string | null;
  /** An agent's: the person who made it. Absent before migration 0009. */
  sponsor_id?: string | null;
  /** When a person last signed in, which their provider checked their address for; null for one who never has, and absent before migration 0024. */
  signed_in_at?: string | null;
  agent_type?: string | null;
};

export type KeyScope = "read" | "write";

export type ApiKeyRow = {
  id: string;
  principal_id: string;
  name: string;
  prefix: string;
  scope: KeyScope;
  can_act_as: number;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  /** Absent before migration 0008; null takes the configured default. */
  quota_publishes_per_day?: number | null;
  /** JSON, read with keyRestrictions; absent before migration 0010, and null for a key limited by its scope alone. */
  restrictions?: string | null;
  /** Absent before migration 0020. An oauth row is a connection, whose client holds tokens instead of a secret. */
  kind?: "key" | "oauth";
  client_id?: string | null;
};

export const API_KEY_PREFIX = "sk_art_";
/** An OAuth access token, which works as the api_keys row of its connection. */
export const ACCESS_TOKEN_PREFIX = "oat_";
/** The sign-in provider's organization ids: anything that is not a short plain token is refused. */
export const ORGANIZATION_ID = /^[\w-]{1,64}$/;
/**
 * Ends the token of a session whose sign-in a claim: term made an admin, with the version of the
 * claim: terms that did. Only the digest is stored, so the mark cannot be added or changed.
 */
const CLAIM_ADMIN_MARK = ".claim-admin-";

/** The account scheduled jobs act as (migration 0005), so their events have an actor. It never holds a key. */
export const SYSTEM_PRINCIPAL_ID = "svc_system";

export function displayName(name: string | null, email: string | null, id: string): string {
  return name || email || id;
}

export function getPrincipal(store: Store, id: string): Promise<Principal | null> {
  return store.first<Principal>("SELECT * FROM principals WHERE id = ?", [id]);
}

/** The columns every schema's principals have, which a query reading one beside other rows names one by one. */
const PRINCIPAL_COLUMNS = ["id", "kind", "email", "name", "organization_id", "created_at", "disabled_at"] as const satisfies readonly (keyof Principal)[];

/** `alias`'s principal columns, each named with `prefix` in front, for principalFrom to read back. */
export function principalColumns(alias: string, prefix: string): string {
  return PRINCIPAL_COLUMNS.map((column) => `${alias}.${column} AS ${prefix}${column}`).join(", ");
}

/** The principal principalColumns read under `prefix`, or null on a row that joined none. */
export function principalFrom(row: Record<string, unknown>, prefix: string): Principal | null {
  if (row[`${prefix}id`] == null) return null;
  return Object.fromEntries(PRINCIPAL_COLUMNS.map((column) => [column, row[`${prefix}${column}`] ?? null])) as Principal;
}

/** The principals among `ids`, read a hundred at a time. */
export async function principalsByID(store: Store, ids: Iterable<string>): Promise<Map<string, Principal>> {
  const rows = await queryIn<Principal>(store, [...ids], (slice) => statement(`SELECT * FROM principals WHERE id IN (${marks(slice)})`, slice));
  return new Map(rows.map((principal) => [principal.id, principal]));
}

export function getUserByEmail(store: Store, email: string): Promise<Principal | null> {
  return store.first<Principal>("SELECT * FROM principals WHERE kind = 'user' AND email = ?", [email.toLowerCase()]);
}

const KEEP_NAME_UNLESS_GIVEN = "name = CASE WHEN excluded.name = '' THEN principals.name ELSE excluded.name END";

/** A service acting for someone who has never signed in creates the person's row, with no organization. */
export async function assertUser(store: Store, email: string, name: string, now: string): Promise<Principal> {
  const normalized = email.toLowerCase();
  await store.run(
    `INSERT INTO principals (id, kind, email, name, created_at) VALUES (?, 'user', ?, ?, ?)
     ON CONFLICT (email) DO UPDATE SET ${KEEP_NAME_UNLESS_GIVEN}`,
    [randomID("usr"), normalized, name, now]
  );
  return assertUserByEmail(store, normalized);
}

/** A sign-in records the organization the provider has for the person now, so leaving one takes effect at the next sign-in. */
export async function recordSignIn(
  store: Store,
  email: string,
  name: string,
  organizationID: string | null,
  now: string
): Promise<Principal> {
  const normalized = email.toLowerCase();
  // WHY: a removal that lands while this sign-in is under way must not be undone by it.
  const organization = (await recordsMembers(store))
    ? `CASE WHEN EXISTS (SELECT 1 FROM organization_members m WHERE m.principal_id = principals.id AND m.organization_id = excluded.organization_id AND m.removed_at IS NOT NULL)
       THEN NULL ELSE excluded.organization_id END`
    : "excluded.organization_id";
  const stamped = await store.hasColumn("principals", "signed_in_at");
  await store.run(
    `INSERT INTO principals (id, kind, email, name, organization_id, created_at${stamped ? ", signed_in_at" : ""}) VALUES (?, 'user', ?, ?, ?, ?${stamped ? ", ?" : ""})
     ON CONFLICT (email) DO UPDATE SET ${KEEP_NAME_UNLESS_GIVEN}, organization_id = ${organization}${stamped ? ", signed_in_at = excluded.signed_in_at" : ""}`,
    [randomID("usr"), normalized, name, organizationID, now, ...(stamped ? [now] : [])]
  );
  return assertUserByEmail(store, normalized);
}

async function assertUserByEmail(store: Store, email: string): Promise<Principal> {
  const user = await getUserByEmail(store, email);
  if (!user) throw new Error(`user ${email} missing right after upsert`);
  return user;
}

export async function createService(store: Store, name: string, now: string): Promise<Principal> {
  const service: Principal = {
    id: randomID("svc"),
    kind: "service",
    email: null,
    name,
    organization_id: null,
    created_at: now,
    disabled_at: null
  };
  await store.run("INSERT INTO principals (id, kind, email, name, created_at) VALUES (?, 'service', NULL, ?, ?)", [
    service.id,
    service.name,
    service.created_at
  ]);
  return service;
}

export function listPrincipals(store: Store, kind: Principal["kind"]): Promise<Principal[]> {
  return store.query<Principal>("SELECT * FROM principals WHERE kind = ? AND id <> ? ORDER BY LOWER(name), id", [kind, SYSTEM_PRINCIPAL_ID]);
}

export function setDisabled(id: string, disabledAt: string | null): Statement {
  return statement("UPDATE principals SET disabled_at = ? WHERE id = ?", [disabledAt, id]);
}

export const AGENT_TYPES = ["claude", "codex", "cursor", "chatgpt", "custom"] as const;
export type AgentType = (typeof AGENT_TYPES)[number];

export type NewAgent = { id: string; name: string; agentType: AgentType; sponsorID: string; organizationID: string | null; createdAt: string };

export function insertAgent(agent: NewAgent): Statement {
  return statement(
    "INSERT INTO principals (id, kind, email, name, organization_id, created_at, sponsor_id, agent_type) VALUES (?, 'agent', NULL, ?, ?, ?, ?, ?)",
    [agent.id, agent.name, agent.organizationID, agent.createdAt, agent.sponsorID, agent.agentType]
  );
}

/** Live agents first, by name. */
export function listSponsoredAgents(store: Store, sponsorID: string): Promise<Principal[]> {
  return store.query<Principal>("SELECT * FROM principals WHERE kind = 'agent' AND sponsor_id = ? ORDER BY disabled_at IS NOT NULL, LOWER(name), id", [sponsorID]);
}

/** Disabling an agent revokes its keys, so enabling its sponsor again brings none of them back. */
export function disableAgentStatements(agentIDs: string[], now: string): Statement[] {
  return agentIDs.flatMap((id) => [
    statement("UPDATE principals SET disabled_at = ? WHERE id = ? AND kind = 'agent' AND disabled_at IS NULL", [now, id]),
    statement("UPDATE api_keys SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL", [now, id])
  ]);
}

export type NewKey = {
  principalID: string;
  name: string;
  scope: KeyScope;
  canActAs: boolean;
  createdBy: string;
  expiresAt: string | null;
  /** Its restrictions besides read_only, which `scope` decides; left out, it has none. They need migration 0010. */
  limits?: KeyLimits;
  /** For an OAuth connection, its client: the row's secret is then never shown, and the client holds tokens instead. Needs migration 0020. */
  clientID?: string;
};

/** The key's row, by column; restrictions only when it has limits, since the column needs migration 0010. */
async function newKey(store: Store, key: NewKey, now: string): Promise<{ id: string; secret: string; row: Record<string, Value> }> {
  const id = randomID("key");
  const secret = `${API_KEY_PREFIX}${randomSecret()}`;
  const row: Record<string, Value> = {
    id,
    principal_id: key.principalID,
    name: key.name,
    key_hash: await sha256Hex(secret),
    prefix: secret.slice(0, API_KEY_PREFIX.length + 6),
    scope: key.scope,
    can_act_as: key.canActAs ? 1 : 0,
    created_by: key.createdBy,
    created_at: now,
    expires_at: key.expiresAt
  };
  if (key.limits) {
    await assertRestrictionsEnabled(store);
    row.restrictions = storedRestrictions(key.scope, key.limits);
  }
  if (key.clientID) Object.assign(row, { kind: "oauth", client_id: key.clientID, prefix: ACCESS_TOKEN_PREFIX });
  return { id, secret, row };
}

/** What is written with a new key, such as its event, given the key's id. */
type Alongside = (id: string) => Statement[];

/** A key's row inserted only while `where` holds. */
function insertKeyWhere(row: Record<string, Value>, where: string, values: Value[]): Statement {
  const columns = Object.keys(row);
  // WHY: Postgres types a SELECT list's parameters as text, so the integer column needs its cast.
  const selected = columns.map((column) => (column === "can_act_as" ? "CAST(? AS INTEGER)" : "?"));
  return statement(`INSERT INTO api_keys (${columns.join(", ")}) SELECT ${selected.join(", ")} WHERE ${where}`, [...Object.values(row), ...values]);
}

/** mintKey's write, for a caller that makes the key in a batch of its own; with `when`, only while what it gives for the key's id holds. */
export async function keyStatement(
  store: Store,
  key: NewKey,
  now: string,
  when?: (id: string) => { sql: string; values: Value[] }
): Promise<{ id: string; secret: string; statement: Statement }> {
  const { id, secret, row } = await newKey(store, key, now);
  if (when) {
    const { sql, values } = when(id);
    return { id, secret, statement: insertKeyWhere(row, sql, values) };
  }
  const columns = Object.keys(row);
  return { id, secret, statement: statement(`INSERT INTO api_keys (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, Object.values(row)) };
}

/** Returns the key itself, which is never stored and cannot be shown again. */
export async function mintKey(store: Store, key: NewKey, now: string, alongside: Alongside = () => []): Promise<{ id: string; secret: string }> {
  const { id, secret, statement: insert } = await keyStatement(store, key, now);
  await store.batch([insert, ...alongside(id)]);
  return { id, secret };
}

/** An agent holds at most this many live keys: one in use, and the one replacing it. */
export const AGENT_LIVE_KEYS = 2;

/** mintKey for an agent, or null when it already holds AGENT_LIVE_KEYS live keys; the write itself counts them, so two at once cannot both get one. */
export async function mintAgentKey(store: Store, key: NewKey, now: string, alongside: Alongside = () => []): Promise<{ id: string; secret: string } | null> {
  const { id, secret, row } = await newKey(store, key, now);
  const [{ changes }] = await store.batch([
    insertKeyWhere(row, "(SELECT COUNT(*) FROM api_keys WHERE principal_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)) < ?", [
      key.principalID,
      now,
      AGENT_LIVE_KEYS
    ]),
    ...alongside(id)
  ]);
  return changes === 0 ? null : { id, secret };
}

export function isLiveKey(key: Pick<ApiKeyRow, "revoked_at" | "expires_at">, now: string): boolean {
  return !key.revoked_at && (!key.expires_at || key.expires_at > now);
}

export async function getKeyBySecret(store: Store, secret: string): Promise<ApiKeyRow | null> {
  return store.first<ApiKeyRow>("SELECT * FROM api_keys WHERE key_hash = ?", [await sha256Hex(secret)]);
}

export function getKey(store: Store, id: string): Promise<ApiKeyRow | null> {
  return store.first<ApiKeyRow>("SELECT * FROM api_keys WHERE id = ?", [id]);
}

export type ApiKeyListing = ApiKeyRow & { principal_name: string; principal_email: string | null; principal_kind: string };

/** Keys with their holders, live ones first, newest first; `where` is over k (api_keys) and p (principals). */
export function listKeysWhere(store: Store, where: string, values: Value[]): Promise<ApiKeyListing[]> {
  return store.query<ApiKeyListing>(
    `SELECT k.*, p.name AS principal_name, p.email AS principal_email, p.kind AS principal_kind
     FROM api_keys k JOIN principals p ON p.id = k.principal_id WHERE ${where}
     ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC`,
    values
  );
}

export function listKeys(store: Store, principalID?: string): Promise<ApiKeyListing[]> {
  return principalID ? listKeysWhere(store, "k.principal_id = ?", [principalID]) : listKeysWhere(store, "1 = 1", []);
}

/** At most one write per key every five minutes, so a busy agent does not write on every call. */
export function touchKey(store: Store, keyID: string, now: Date): Promise<unknown> {
  const staleBefore = new Date(now.getTime() - 5 * 60_000).toISOString();
  return store.run("UPDATE api_keys SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)", [
    now.toISOString(),
    keyID,
    staleBefore
  ]);
}

export async function createSession(
  store: Store,
  principalID: string,
  now: Date,
  days: number,
  claimTermsVersion: string | null = null
): Promise<string> {
  const token = `${randomSecret()}${claimTermsVersion ? `${CLAIM_ADMIN_MARK}${claimTermsVersion}` : ""}`;
  const expiresAt = new Date(now.getTime() + days * 86_400_000).toISOString();
  await store.batch([
    statement("DELETE FROM sessions WHERE expires_at < ?", [now.toISOString()]),
    statement("INSERT INTO sessions (token_hash, principal_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [
      await sha256Hex(token),
      principalID,
      now.toISOString(),
      expiresAt
    ])
  ]);
  return token;
}

export function claimAdminVersion(token: string): string | null {
  const at = token.indexOf(CLAIM_ADMIN_MARK);
  return at === -1 ? null : token.slice(at + CLAIM_ADMIN_MARK.length);
}

/** A person's live membership in one organization, as a member or an admin. */
export type Membership = { organization_id: string; role: "member" | "admin" };

/** Whom a session or key belongs to, and their live memberships, which the same query reads once migration 0011 records them. */
export type Holder = { principal: Principal; memberships: Membership[] };

async function holderWhere(store: Store, from: string, where: string, values: Value[]): Promise<Holder | null> {
  const members = await recordsMembers(store);
  // WHY: every live membership, one row each, because where someone acts can differ from the organization stored on
  // them: staff and services act in the team. Only withMembership knows where they act, and it counts that membership alone.
  const rows = await store.query<Principal & { membership_organization?: string | null; membership_role?: Membership["role"] | null }>(
    `SELECT p.*${members ? ", m.organization_id AS membership_organization, m.role AS membership_role" : ""}
     FROM ${from}${members ? " LEFT JOIN organization_members m ON m.principal_id = p.id AND m.removed_at IS NULL" : ""} WHERE ${where}`,
    values
  );
  if (rows.length === 0) return null;
  const memberships = rows.flatMap(({ membership_organization, membership_role }) =>
    membership_organization && membership_role ? [{ organization_id: membership_organization, role: membership_role }] : []
  );
  const { membership_organization: _organization, membership_role: _role, ...principal } = rows[0];
  return { principal, memberships };
}

export async function getSessionHolder(store: Store, token: string, now: string): Promise<Holder | null> {
  return holderWhere(store, "sessions s JOIN principals p ON p.id = s.principal_id", "s.token_hash = ? AND s.expires_at > ? AND p.disabled_at IS NULL", [
    await sha256Hex(token),
    now
  ]);
}

export function getHolder(store: Store, id: string): Promise<Holder | null> {
  return holderWhere(store, "principals p", "p.id = ?", [id]);
}

export async function deleteSession(store: Store, token: string): Promise<void> {
  await store.run("DELETE FROM sessions WHERE token_hash = ?", [await sha256Hex(token)]);
}

export function deleteSessionsOf(principalID: string): Statement {
  return statement("DELETE FROM sessions WHERE principal_id = ?", [principalID]);
}

/** Migration 0011 adds organizations and their members. */
export function recordsMembers(store: Store): Promise<boolean> {
  return store.hasTable("organization_members");
}

/** Whether an admin removed `principalID` from `organizationID`, which only a new invite undoes. */
export async function removedFrom(store: Store, organizationID: string, principalID: string): Promise<boolean> {
  if (!(await recordsMembers(store))) return false;
  const row = await store.first<{ removed_at: string | null }>("SELECT removed_at FROM organization_members WHERE organization_id = ? AND principal_id = ?", [
    organizationID,
    principalID
  ]);
  return Boolean(row?.removed_at);
}
