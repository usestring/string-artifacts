import { getBase64Decoded } from "../crypto_helpers";

/** What Supabase Auth's /authorize takes as provider=, and the button each gets (supabase/auth provider_constants.go). */
const OAUTH_PROVIDERS: Record<string, string> = {
  apple: "Apple",
  azure: "Microsoft",
  bitbucket: "Bitbucket",
  discord: "Discord",
  facebook: "Facebook",
  figma: "Figma",
  fly: "Fly.io",
  github: "GitHub",
  gitlab: "GitLab",
  google: "Google",
  kakao: "Kakao",
  keycloak: "Keycloak",
  linkedin: "LinkedIn",
  linkedin_oidc: "LinkedIn",
  notion: "Notion",
  slack: "Slack",
  slack_oidc: "Slack",
  snapchat: "Snapchat",
  spotify: "Spotify",
  twitch: "Twitch",
  twitter: "Twitter",
  vercel_marketplace: "Vercel",
  workos: "WorkOS",
  x: "X",
  zoom: "Zoom"
};

/** A provider the operator registered in Supabase Auth, which its API names custom:<identifier>. */
const CUSTOM_PROVIDER = /^custom:[a-z0-9][a-z0-9._-]*$/;

/** `email` sends a link by email; `sso` is SAML single sign-on, found by the address's domain; any other is an OAuth provider. */
export type SupabaseMethod = { name: string; label: string };

export const isOAuthMethod = (name: string) => name !== "email" && name !== "sso";

/**
 * AUTH_SUPABASE_METHODS: a comma list of `email`, `sso`, providers by Supabase's name for them (`google`) and
 * `custom:<identifier>`. An OAuth method may take its button's label after `=`, as `custom:okta=Okta`. Unset, it is
 * `email`, which every Supabase project has on.
 */
export function parseSupabaseMethods(value: string | undefined): SupabaseMethod[] {
  const items = (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const methods: SupabaseMethod[] = [];
  for (const item of items.length ? items : ["email"]) {
    const equals = item.indexOf("=");
    const name = (equals < 0 ? item : item.slice(0, equals)).trim().toLowerCase();
    const label = equals < 0 ? "" : item.slice(equals + 1).trim();
    if (!isOAuthMethod(name) && equals >= 0) throw new Error(`AUTH_SUPABASE_METHODS: ${name} takes no label; only an OAuth provider's button has one`);
    if (isOAuthMethod(name) && !Object.hasOwn(OAUTH_PROVIDERS, name) && !CUSTOM_PROVIDER.test(name)) {
      throw new Error(`AUTH_SUPABASE_METHODS: "${name}" is not email, sso, custom:<identifier> or a provider Supabase Auth names, such as google or github`);
    }
    if (equals >= 0 && (label === "" || label.length > 40)) throw new Error(`AUTH_SUPABASE_METHODS: the label after ${name}= must be 1 to 40 characters`);
    if (methods.some((method) => method.name === name)) throw new Error(`AUTH_SUPABASE_METHODS lists ${name} twice`);
    methods.push({ name, label: label || OAUTH_PROVIDERS[name] || name.replace(/^custom:/, "") });
  }
  return methods;
}

function legacyKeyRole(key: string): unknown {
  const payload = key.split(".").length === 3 ? getBase64Decoded(key.split(".")[1]) : null;
  if (!payload) return undefined;
  try {
    return (JSON.parse(new TextDecoder().decode(payload)) as { role?: unknown }).role;
  } catch {
    return undefined;
  }
}

/**
 * AUTH_SUPABASE_PUBLISHABLE_KEY: the project's publishable key (`sb_publishable_…`) or its legacy anon key, a JWT whose
 * role is anon. A secret or service_role key passes every row-level security policy, so one set here by mistake is
 * refused, not sent with each sign-in.
 */
export function assertPublishableKey(value: string | undefined): string {
  const key = value?.trim() ?? "";
  if (!key) throw new Error("AUTH_SUPABASE_PUBLISHABLE_KEY is not set: copy the publishable key (sb_publishable_…) from the Supabase project's Settings → API Keys");
  const role = legacyKeyRole(key);
  if (key.startsWith("sb_secret_") || role === "service_role") {
    throw new Error("AUTH_SUPABASE_PUBLISHABLE_KEY holds a secret key, which bypasses row-level security; use the publishable key (sb_publishable_…) or the legacy anon key");
  }
  if (!key.startsWith("sb_publishable_") && role !== "anon") {
    throw new Error("AUTH_SUPABASE_PUBLISHABLE_KEY is not a Supabase publishable key (sb_publishable_…) or legacy anon key");
  }
  return key;
}

/**
 * A claim path under user_metadata, refused: anyone signed in can write their own user_metadata through Supabase's
 * API, so it must never decide an admin. app_metadata and a Custom Access Token Hook's claims are
 * the project's to set.
 */
export function assertProjectClaim(setting: string, path: string | null | undefined): void {
  if (path && (path === "user_metadata" || path.startsWith("user_metadata."))) {
    throw new Error(`${setting} reads ${path}, which every person can set on their own Supabase account; read app_metadata or a claim a Custom Access Token Hook adds`);
  }
}
