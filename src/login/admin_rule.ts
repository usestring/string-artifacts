/** AUTH_ADMIN_RULE, parsed: anyone any term names is an instance admin. */
export type AdminRule = {
  domains: string[];
  emails: string[];
  claims: { path: string; values: string[] }[];
};

const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
export const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

function list(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseList(name: string, value: string, pattern: RegExp, what: string): string[] {
  const items = list(value.toLowerCase().replace(/\s+/g, ","));
  for (const item of items) {
    if (!pattern.test(item)) throw new Error(`${name}: "${item}" is not ${what}`);
  }
  return items;
}

export const parseDomains = (name: string, value: string) => parseList(name, value, DOMAIN, "a domain such as example.com");
export const parseEmails = (name: string, value: string) => parseList(name, value, EMAIL, "an email address");

/** Terms are separated by spaces; each takes a comma list: `domain:example.com emails:a@example.com,b@example.org claim:groups=admins`. */
export function parseAdminRule(text: string | undefined): AdminRule {
  const rule: AdminRule = { domains: [], emails: [], claims: [] };
  for (const term of (text ?? "").split(/\s+/).filter(Boolean)) {
    const [, kind, value] = term.match(/^(domain|emails|claim):(.+)$/) ?? [];
    if (kind === "domain") rule.domains.push(...parseDomains("AUTH_ADMIN_RULE domain:", value));
    else if (kind === "emails") rule.emails.push(...parseEmails("AUTH_ADMIN_RULE emails:", value));
    else if (kind === "claim") {
      const equals = value.indexOf("=");
      const path = equals > 0 ? value.slice(0, equals) : "";
      const values = list(value.slice(equals + 1));
      if (!path || values.length === 0) throw new Error(`AUTH_ADMIN_RULE "${term}" is not claim:<claim>=<value>[,<value>]`);
      rule.claims.push({ path, values });
    } else {
      throw new Error(`AUTH_ADMIN_RULE term "${term}" is not one of domain:, emails: or claim:`);
    }
  }
  return rule;
}

/**
 * The claim at a dotted path. A key that itself contains dots, such as an Auth0 namespaced claim
 * `https://example.com/roles`, is matched whole before the path is split.
 */
export function readClaim(source: unknown, path: string): unknown {
  if (typeof source !== "object" || source === null || Array.isArray(source)) return undefined;
  const record = source as Record<string, unknown>;
  if (Object.hasOwn(record, path)) return record[path];
  for (let dot = path.lastIndexOf("."); dot > 0; dot = path.lastIndexOf(".", dot - 1)) {
    const head = path.slice(0, dot);
    if (Object.hasOwn(record, head)) return readClaim(record[head], path.slice(dot + 1));
  }
  return undefined;
}

export type AdminConfig = { adminRule: AdminRule; bootstrapAdmins: string[] };

/** Email terms can be checked on every request, and hold for as long as the address does. */
export function isAdminByEmail(auth: AdminConfig, email: string | null): boolean {
  if (email === null) return false;
  const address = email.toLowerCase();
  return (
    auth.adminRule.domains.some((domain) => address.endsWith(`@${domain}`)) ||
    auth.adminRule.emails.includes(address) ||
    auth.bootstrapAdmins.includes(address)
  );
}

/** claim: terms, which only a sign-in can check: claims are not stored. */
export function isAdminByClaims(rule: AdminRule, claims: Record<string, unknown>): boolean {
  return rule.claims.some(({ path, values }) => {
    const claim = readClaim(claims, path);
    return (Array.isArray(claim) ? claim : [claim]).some(
      (item) => ["string", "number", "boolean"].includes(typeof item) && values.includes(String(item))
    );
  });
}

/** Changes whenever the claim: terms do, so a session they made an admin's ends when they change. */
export function claimTermsVersion(rule: AdminRule): string | null {
  if (rule.claims.length === 0) return null;
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(rule.claims)) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  return hash.toString(36);
}

export function describeAdminRule(auth: AdminConfig): string {
  const { domains, emails, claims } = auth.adminRule;
  const parts = [
    ...domains.map((domain) => `anyone with an @${domain} email`),
    ...emails,
    ...auth.bootstrapAdmins,
    ...claims.map(({ path, values }) => `anyone whose sign-in carries ${path} ${values.join(" or ")}`)
  ];
  return parts.length ? parts.join(", ") : "nobody: AUTH_ADMIN_RULE is empty";
}
