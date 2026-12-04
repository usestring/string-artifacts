// Password sign-in's accounts (password sign-in, the default; docs/auth/password.md): the rules a new password meets,
// the rows that hold each person's hash and set-password link (migration 0039), and what an admin, the person and the
// command line change. The hashing itself is src/password_hashing.ts.
import { buildCaller, EMAIL, forRequest, readCookie, SESSION_COOKIE, type Caller } from "./auth";
import { TEAM, type Config } from "./config";
import { hmacSign, randomID, randomSecret, sha256Hex } from "./crypto_helpers";
import { badRequest, conflict, forbidden, notEnabled, notFound, tooManyRequests } from "./errors";
import { eventStatement, recordsAudit, systemEventStatement, type EventGuard } from "./events";
import { assertUser, deleteSessionsOf, getUserByEmail, type Principal } from "./identity";
import type { PasswordHasher } from "./password_hashing";
import { statement, type Statement, type Store, type Value } from "./store/store";
import { DAY_MS } from "./time";

/** NIST SP 800-63B-4 §3.1.1.2: at least 15 characters for a password that is the only factor, as it is here. */
export const MIN_PASSWORD = 15;
/** Past the 64 NIST asks verifiers to allow, so a password manager's longest fits, and short enough to check cheaply. */
export const MAX_PASSWORD = 256;
/** How long a set-password link works. */
export const SET_PASSWORD_LINK_DAYS = 3;
export const PASSWORDS_MIGRATION = "0039_passwords.sql";
/** What the forms say about choosing one, as NIST asks verifiers to guide people. */
export const PASSWORD_HINT = `At least ${MIN_PASSWORD} characters. A few unrelated words make a good password, or let a password manager make one.`;

/** NFC, as NIST asks, so the same password typed on another keyboard or system hashes the same. */
export const normalizedPassword = (password: string) => password.normalize("NFC");

const squashed = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

// The alphabet, the digits and three keyboard layouts' letter rows, each also backwards.
const RUNS = ["abcdefghijklmnopqrstuvwxyz", "0123456789", "qwertyuiopasdfghjklzxcvbnm", "qwertzuiopasdfghjklyxcvbnm", "azertyuiopqsdfghjklmwxcvbn"].flatMap((run) => [
  run,
  [...run].reverse().join("")
]);

/**
 * Why `password`, normalized, cannot be the password of `email`, or null. NIST asks for a length counted in code
 * points, no rules about kinds of characters, and a blocklist of expected passwords compared whole: here the address
 * itself, the product's name, something shorter repeated, and a run along the alphabet or a keyboard.
 */
export function passwordProblem(password: string, email: string): string | null {
  const length = [...password].length;
  if (length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters: a few unrelated words make a good password`;
  if (length > MAX_PASSWORD) return `Use at most ${MAX_PASSWORD} characters`;
  const plain = squashed(password) || password.toLowerCase();
  if ([email, email.slice(0, email.indexOf("@")), "String Artifacts"].some((expected) => squashed(expected) === plain)) {
    return "That password is your email address or this site's name: choose another";
  }
  if (/^(.+?)\1+$/su.test(plain)) return "That password repeats itself: choose another";
  if (plain.length >= 4 && RUNS.some((run) => run.repeat(Math.ceil(plain.length / run.length) + 1).includes(plain))) {
    return "That password runs along the alphabet or the keyboard: choose another";
  }
  return null;
}

/** Migration 0039 adds the passwords table. */
export function passwordsEnabled(store: Store): Promise<boolean> {
  return store.hasTable("passwords");
}

async function assertEnabled(store: Store): Promise<void> {
  if (!(await passwordsEnabled(store))) throw notEnabled(`Password sign-in starts once a person applies migrations/${PASSWORDS_MIGRATION}`);
}

/** The bucket one address's password attempts fill, keyed so the stored name cannot be read back as the address. */
export function attemptsKey(config: Config, email: string): Promise<string> {
  return hmacSign(config.signingKey, `password:${email}`);
}

/** Refuses an address outside AUTH_ALLOWED_DOMAINS, which could never sign in. */
export function assertAllowedAddress(config: Config, email: string): void {
  const { allowedDomains } = config.auth;
  if (allowedDomains.length && !allowedDomains.some((domain) => email.endsWith(`@${domain}`))) {
    throw badRequest(`Only ${allowedDomains.map((domain) => `@${domain}`).join(" or ")} email addresses can sign in here`);
  }
}

/** What every password event is about, so the team's audit log lists it under the person. */
const about = (principalID: string) => ({ organization_id: TEAM.id, principal_id: principalID });

/** The person who signs in as `email`, with the hash of their password; null for an address with no password set. */
export async function storedPassword(store: Store, email: string): Promise<{ principal: Principal; hash: string } | null> {
  const row = await store.first<Principal & { password_hash: string }>(
    "SELECT p.*, w.hash AS password_hash FROM passwords w JOIN principals p ON p.id = w.principal_id WHERE p.kind = 'user' AND p.email = ? AND w.hash IS NOT NULL",
    [email.toLowerCase()]
  );
  if (!row) return null;
  const { password_hash: hash, ...principal } = row;
  return { principal, hash };
}

/** Replaces a hash made with older parameters by one made now, unless the password changed meanwhile. */
export async function rehash(config: Config, principalID: string, stored: string, password: string): Promise<void> {
  await config.store.run("UPDATE passwords SET hash = ? WHERE principal_id = ? AND hash = ?", [await config.passwords.hash(password), principalID, stored]);
}

/** Makes `hash` the person's password, in place of any password or link they had. */
function setPasswordStatement(principalID: string, hash: string, now: string): Statement {
  return statement(
    `INSERT INTO passwords (principal_id, hash, set_at, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (principal_id) DO UPDATE SET hash = excluded.hash, set_at = excluded.set_at, link_hash = NULL, link_expires_at = NULL`,
    [principalID, hash, now, now]
  );
}

/** A set-password link an admin is shown once, to send to the person it is for. */
export type IssuedLink = { email: string; url: string; expiresAt: string };

/** A new link's address, its token's digest, which is all that is kept, and when it stops working. */
async function newLink(config: Config, now: Date): Promise<{ url: string; hash: string; expiresAt: string }> {
  const token = randomSecret();
  return { url: `${config.appOrigin}/auth/password/${token}`, hash: await sha256Hex(token), expiresAt: new Date(now.getTime() + SET_PASSWORD_LINK_DAYS * DAY_MS).toISOString() };
}

/** Only the admin rule's admins, in a browser session, manage passwords, and only where people sign in with one. */
function assertManages(config: Config, caller: Caller): void {
  if (config.auth.provider !== "password" || !caller.isAdmin) throw notFound();
}

/** Someone with password sign-in whom `caller` may reset or remove: anyone but themselves, who use Settings. */
async function passwordHolder(config: Config, caller: Caller, principalID: string): Promise<Principal & { email: string }> {
  const person = await config.store.first<Principal & { email: string }>(
    "SELECT p.* FROM passwords w JOIN principals p ON p.id = w.principal_id WHERE w.principal_id = ? AND p.kind = 'user'",
    [principalID]
  );
  if (!person) throw notFound("principal");
  if (person.id === caller.principal.id) throw badRequest("Change your own password on Settings");
  return person;
}

/**
 * Gives someone password sign-in, making their account if they have none: a link, shown once, with which they choose
 * their password. An address that already has password sign-in is refused; an admin resets it instead.
 */
export async function addPasswordSignIn(config: Config, caller: Caller, email: string): Promise<IssuedLink> {
  assertManages(config, caller);
  await assertEnabled(config.store);
  const address = email.trim().toLowerCase();
  if (!EMAIL.test(address) || address.length > 254) throw badRequest("Give the person's email address");
  assertAllowedAddress(config, address);
  const now = new Date();
  const existing = await getUserByEmail(config.store, address);
  if (existing?.disabled_at) throw conflict(`${address} is disabled: enable them before giving them a password`);
  const person = existing ?? (await assertUser(config.store, address, "", now.toISOString()));
  const link = await newLink(config, now);
  const made: EventGuard = { sql: "EXISTS (SELECT 1 FROM passwords WHERE principal_id = ? AND link_hash = ?)", values: [person.id, link.hash] };
  const [added] = await config.store.batch([
    statement("INSERT INTO passwords (principal_id, link_hash, link_expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (principal_id) DO NOTHING", [
      person.id,
      link.hash,
      link.expiresAt,
      now.toISOString()
    ]),
    eventStatement(caller, "password.add", null, about(person.id), now.toISOString(), made)
  ]);
  if (added.changes === 0) throw conflict(`${address} already has password sign-in: reset their password instead`);
  return { email: address, url: link.url, expiresAt: link.expiresAt };
}

/** Ends someone's password, and with it their sessions, and gives a link, shown once, with which they choose a new one. */
export async function resetPassword(config: Config, caller: Caller, principalID: string): Promise<IssuedLink> {
  assertManages(config, caller);
  await assertEnabled(config.store);
  const person = await passwordHolder(config, caller, principalID);
  const now = new Date();
  const link = await newLink(config, now);
  await config.store.batch([
    statement("UPDATE passwords SET hash = NULL, set_at = NULL, link_hash = ?, link_expires_at = ? WHERE principal_id = ?", [link.hash, link.expiresAt, person.id]),
    deleteSessionsOf(person.id),
    eventStatement(caller, "password.reset", null, about(person.id), now.toISOString(), {
      sql: "EXISTS (SELECT 1 FROM passwords WHERE principal_id = ? AND link_hash = ?)",
      values: [person.id, link.hash]
    })
  ]);
  return { email: person.email, url: link.url, expiresAt: link.expiresAt };
}

/** Takes away someone's password sign-in and ends their sessions. Their pages, agents and keys stay; disabling them stops those. */
export async function removePasswordSignIn(config: Config, caller: Caller, principalID: string): Promise<void> {
  assertManages(config, caller);
  await assertEnabled(config.store);
  const person = await passwordHolder(config, caller, principalID);
  const now = new Date().toISOString();
  await config.store.batch([
    eventStatement(caller, "password.remove", null, about(person.id), now, { sql: "EXISTS (SELECT 1 FROM passwords WHERE principal_id = ?)", values: [person.id] }),
    statement("DELETE FROM passwords WHERE principal_id = ?", [person.id]),
    deleteSessionsOf(person.id)
  ]);
}

export type PasswordChange = { current: string; password: string; repeat: string };

/** The signed-in person's new password, given their current one. Their other sessions end; this one stays. */
export async function changePassword(config: Config, caller: Caller, request: Request, change: PasswordChange): Promise<void> {
  const email = caller.principal.email;
  if (config.auth.provider !== "password" || caller.surface !== "browser" || caller.principal.kind !== "user" || !email) throw notFound();
  await assertEnabled(config.store);
  const hasher = config.passwords;
  // WHY: the same budget as signing in, so a session left open cannot be used to guess the password faster.
  if (!(await config.rateLimits.password_attempts.limit(await attemptsKey(config, email)))) throw tooManyRequests("Too many password tries for your address; wait a minute and try again");
  const stored = await storedPassword(config.store, email);
  if (!(await hasher.verify(normalizedPassword(change.current), stored?.hash ?? null)) || !stored) throw forbidden("Your current password is wrong");
  const password = normalizedPassword(change.password);
  if (password !== normalizedPassword(change.repeat)) throw badRequest("The new password and its repeat differ");
  const problem = passwordProblem(password, email);
  if (problem) throw badRequest(problem);
  const now = new Date().toISOString();
  const session = await sha256Hex(readCookie(request, SESSION_COOKIE) ?? "");
  await config.store.batch([
    setPasswordStatement(caller.principal.id, await hasher.hash(password), now),
    statement("DELETE FROM sessions WHERE principal_id = ? AND token_hash <> ?", [caller.principal.id, session]),
    eventStatement(caller, "password.change", null, about(caller.principal.id), now)
  ]);
}

/** The person a set-password link is for while it works; null once it expired, was used or replaced, or they are disabled. */
export async function linkHolder(store: Store, token: string, now: string): Promise<(Principal & { email: string }) | null> {
  if (!(await passwordsEnabled(store))) return null;
  return store.first<Principal & { email: string }>(
    "SELECT p.* FROM passwords w JOIN principals p ON p.id = w.principal_id WHERE w.link_hash = ? AND w.link_expires_at > ? AND p.disabled_at IS NULL",
    [await sha256Hex(token), now]
  );
}

/**
 * Makes `password` the password of `person`, whom `token`'s link is for, and spends the link; any session of theirs
 * ends. False when the link stopped working meanwhile, which then changes nothing.
 */
export async function setPasswordWithLink(config: Config, request: Request, token: string, person: Principal, password: string): Promise<boolean> {
  const now = new Date().toISOString();
  const linkHash = await sha256Hex(token);
  const live: EventGuard = { sql: "EXISTS (SELECT 1 FROM passwords WHERE principal_id = ? AND link_hash = ? AND link_expires_at > ?)", values: [person.id, linkHash, now] };
  // The person acts for themselves, as they will once signed in, so the event says who chose the password and from where.
  const caller = await forRequest(config, buildCaller(config, person, person, "write", "browser", person.organization_id), request);
  const hash = await config.passwords.hash(password);
  const [, , spent] = await config.store.batch([
    eventStatement(caller, "password.set", null, { ...about(person.id), via: "link" }, now, live),
    statement(`DELETE FROM sessions WHERE principal_id = ? AND ${live.sql}`, [person.id, ...live.values]),
    statement("UPDATE passwords SET hash = ?, set_at = ?, link_hash = NULL, link_expires_at = NULL WHERE principal_id = ? AND link_hash = ? AND link_expires_at > ?", [
      hash,
      now,
      person.id,
      linkHash,
      now
    ])
  ]);
  return spent.changes === 1;
}

/**
 * The command line's set-password: `password`, already checked, becomes `email`'s, making their account if they have
 * none, and their sessions end. The system account is its actor, since the shell it runs in has no one signed in.
 */
export async function setPasswordAsOperator(store: Store, hasher: PasswordHasher, email: string, password: string, now: string): Promise<void> {
  if (!(await passwordsEnabled(store))) throw new Error(`the database lacks migrations/${PASSWORDS_MIGRATION}; run \`bun src/cli.ts migrate\` first`);
  const person = await assertUser(store, email, "", now);
  if (person.disabled_at) throw new Error(`${email} is disabled; enable them on /admin first`);
  await store.batch([
    setPasswordStatement(person.id, await hasher.hash(password), now),
    deleteSessionsOf(person.id),
    systemEventStatement("password.set", null, { ...about(person.id), via: "command line" }, now, undefined, await recordsAudit(store))
  ]);
}

/** What the SQL set-password writes puts where the person's ID goes, since it finds them by address. */
const PERSON = "<principal id>";

/** `value` written into SQL text. */
function sqlLiteral(value: Value): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

/** `written` with each value in place of its `?`, and PERSON, wherever it stands, as the ID of `email`'s account. */
function sqlText(written: Statement, email: string): string {
  const person = `(SELECT id FROM principals WHERE kind = 'user' AND email = ${sqlLiteral(email)})`;
  const parts = written.sql.split("?");
  if (parts.length !== written.params.length + 1) throw new Error(`a statement has ${parts.length - 1} placeholders for ${written.params.length} values`);
  return parts.reduce((text, part, index) => {
    const value = written.params[index - 1];
    if (value === PERSON) return `${text}${person}${part}`;
    if (typeof value === "string" && value.includes(PERSON)) return `${text}replace(${sqlLiteral(value)}, ${sqlLiteral(PERSON)}, ${person})${part}`;
    return `${text}${sqlLiteral(value)}${part}`;
  });
}

/**
 * set-password --sql: what setPasswordAsOperator writes, as SQL for `wrangler d1 execute`, since a Worker's database
 * takes no connection from the command line. It finds the person by address, so it serves whether or not they have an
 * account, and holds the password's hash, never the password.
 */
export async function operatorPasswordSQL(hasher: PasswordHasher, email: string, password: string, now: string): Promise<string> {
  const written = [
    statement("INSERT INTO principals (id, kind, email, name, created_at) VALUES (?, 'user', ?, '', ?) ON CONFLICT (email) DO NOTHING", [randomID("usr"), email, now]),
    setPasswordStatement(PERSON, await hasher.hash(password), now),
    deleteSessionsOf(PERSON),
    systemEventStatement("password.set", null, { ...about(PERSON), via: "command line" }, now, undefined, true)
  ];
  return written.map((one) => `${sqlText(one, email)};`).join("\n");
}

/** One row of Admin's list of who signs in with a password. */
export type PasswordListing = { principal_id: string; email: string; name: string; set_at: string | null; link_expires_at: string | null; disabled_at: string | null };

export function listPasswords(store: Store): Promise<PasswordListing[]> {
  return store.query<PasswordListing>(
    "SELECT w.principal_id, p.email, p.name, w.set_at, w.link_expires_at, p.disabled_at FROM passwords w JOIN principals p ON p.id = w.principal_id ORDER BY p.email",
    []
  );
}
