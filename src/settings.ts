import { readFileSync } from "node:fs";

import type { Env } from "./config";
import type { Credentials } from "./store/sigv4";

/** Where a setting sits in the TOML file ARTIFACTS_CONFIG names; a secret has no place there. */
type Placement = { section: string; key: string; separator?: string };

/**
 * Everything a self-hosted server or the CLI reads. Each is an environment variable, which wins; then the file
 * that `<NAME>_FILE` names, for secrets mounted as files; then the TOML file, for what is not secret; then the
 * defaults file ARTIFACTS_DEFAULTS names, in the same form, which the Docker image ships.
 */
const SETTINGS = {
  APP_ORIGIN: { section: "domains", key: "app" },
  CONTENT_ORIGIN: { section: "domains", key: "content" },
  UI_FRAME_ANCESTORS: { section: "domains", key: "ui_frame_ancestors", separator: " " },
  STORE_URL: { section: "storage", key: "records" },
  BLOBS_URL: { section: "storage", key: "files" },
  MAX_FILES: { section: "limits", key: "files" },
  MAX_MEGABYTES: { section: "limits", key: "megabytes" },
  TRASH_DAYS: { section: "trash", key: "days" },
  ANALYTICS_DAYS: { section: "analytics", key: "days" },
  KNOWLEDGE_STALE_DAYS: { section: "knowledge", key: "stale_days" },
  QUOTA_BYTES: { section: "quotas", key: "bytes" },
  QUOTA_ARTIFACTS: { section: "quotas", key: "artifacts" },
  QUOTA_PUBLISHES_PER_DAY: { section: "quotas", key: "publishes_per_day" },
  KEY_WRITES_PER_MINUTE: { section: "rate_limits", key: "key_writes_per_minute" },
  KEY_READS_PER_MINUTE: { section: "rate_limits", key: "key_reads_per_minute" },
  SIGN_INS_PER_MINUTE: { section: "rate_limits", key: "sign_ins_per_minute" },
  ABUSE_REPORTS_PER_MINUTE: { section: "rate_limits", key: "abuse_reports_per_minute" },
  STATE_WRITES_PER_MINUTE: { section: "rate_limits", key: "state_writes_per_minute" },
  STATE_READS_PER_MINUTE: { section: "rate_limits", key: "state_reads_per_minute" },
  STATE_MAX_BYTES: { section: "limits", key: "state_bytes" },
  STATE_MAX_DOCUMENTS: { section: "limits", key: "state_documents" },
  OAUTH_REGISTRATIONS_PER_MINUTE: { section: "rate_limits", key: "oauth_registrations_per_minute" },
  KEYLESS_PUBLISHES_PER_MINUTE: { section: "rate_limits", key: "keyless_publishes_per_minute" },
  KEYLESS_PUBLISH: { section: "keyless", key: "publish" },
  KEYLESS_MAX_MEGABYTES: { section: "keyless", key: "megabytes" },
  KEYLESS_LIVE_PER_ADDRESS: { section: "keyless", key: "live_per_address" },
  KEYLESS_LIVE_MAX: { section: "keyless", key: "live_max" },
  KEYLESS_GLOBAL_PER_MINUTE: { section: "keyless", key: "global_per_minute" },
  MAX_CONNECTION_DAYS: { section: "oauth", key: "max_connection_days" },
  DEVICE_LOGINS_PER_MINUTE: { section: "rate_limits", key: "device_logins_per_minute" },
  PASSWORD_ATTEMPTS_PER_MINUTE: { section: "rate_limits", key: "password_attempts_per_minute" },
  DEVICE_CODE_MINUTES: { section: "oauth", key: "device_code_minutes" },
  CACHE_DRIVER: { section: "cache", key: "driver" },
  CACHE_MEGABYTES: { section: "cache", key: "megabytes" },
  REDIS_URL: { section: "cache", key: "redis_url" },
  PORT: { section: "server", key: "port" },
  HOST: { section: "server", key: "host" },
  TRUST_PROXY: { section: "server", key: "trust_proxy" },
  MIGRATE_ON_START: { section: "server", key: "migrate_on_start" },
  AUTH_PROVIDER: { section: "auth", key: "provider" },
  AUTH_ISSUER: { section: "auth", key: "issuer" },
  AUTH_CLIENT_ID: { section: "auth", key: "client_id" },
  AUTH_SCOPES: { section: "auth", key: "scopes", separator: " " },
  AUTH_TOKEN_AUTH_METHOD: { section: "auth", key: "token_auth_method" },
  AUTH_SUPABASE_PUBLISHABLE_KEY: { section: "auth", key: "supabase_publishable_key" },
  AUTH_SUPABASE_METHODS: { section: "auth", key: "supabase_methods" },
  AUTH_ADMIN_RULE: { section: "auth", key: "admin_rule", separator: " " },
  AUTH_ALLOWED_DOMAINS: { section: "auth", key: "allowed_domains" },
  AUTH_BOOTSTRAP_ADMINS: { section: "auth", key: "bootstrap_admins" },
  AUTH_OWNERS: { section: "auth", key: "owners" },
  AUTH_STAFF_SESSION_DAYS: { section: "auth", key: "staff_session_days" },
  AUTH_SESSION_DAYS: { section: "auth", key: "session_days" },
  MEMBERS_PUBLISH: { section: "auth", key: "members_publish" },
  BROWSER_URL: { section: "thumbnails", key: "browser" },
  MAIL_FROM: { section: "mail", key: "from" },
  SIGNING_KEY: null,
  AUTH_CLIENT_SECRET: null,
  SLACK_BOT_TOKEN: null,
  SLACK_SIGNING_SECRET: null,
  RESEND_API_KEY: null,
  S3_ACCESS_KEY_ID: null,
  S3_SECRET_ACCESS_KEY: null,
  S3_SESSION_TOKEN: null
} satisfies Record<string, Placement | null>;

export type SettingName = keyof typeof SETTINGS;
const NAMES = Object.keys(SETTINGS) as SettingName[];
const placementOf = (name: SettingName): Placement | null => SETTINGS[name];

/** What only the server reads; the Worker gets every other setting as its environment. */
const SERVER_ONLY = new Set<string>(["STORE_URL", "BLOBS_URL", "REDIS_URL", "PORT", "HOST", "TRUST_PROXY", "MIGRATE_ON_START", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_SESSION_TOKEN"] satisfies SettingName[]);

/**
 * Settings that only make sense as a pair. A default never completes one the operator set half of, which would put a
 * public app host beside a content host on this machine, or records in Postgres beside files in the container.
 */
const PARTNERS = new Map<string, SettingName>([
  ["APP_ORIGIN", "CONTENT_ORIGIN"],
  ["CONTENT_ORIGIN", "APP_ORIGIN"],
  ["STORE_URL", "BLOBS_URL"],
  ["BLOBS_URL", "STORE_URL"]
]);

type Source = Record<string, string | undefined>;

function tomlValue(variable: string, placement: Placement, value: unknown): string {
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.join(placement.separator ?? ",");
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  throw new Error(`[${placement.section}] ${placement.key} in ${variable} must be a string, number, true or false, or a list of strings`);
}

/**
 * The settings named in the TOML file `variable` names, refusing a key it does not know and a secret, which belongs
 * in the environment, as does a URL's password.
 */
function readTOML(variable: "ARTIFACTS_CONFIG" | "ARTIFACTS_DEFAULTS", path: string): Map<string, string> {
  const placements = new Map(
    NAMES.flatMap((name) => {
      const placement = placementOf(name);
      return placement ? [[`${placement.section}.${placement.key}`, { name, placement }] as const] : [];
    })
  );
  const values = new Map<string, string>();
  const parsed = Bun.TOML.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  for (const [section, table] of Object.entries(parsed)) {
    if (typeof table !== "object" || table === null || Array.isArray(table)) throw new Error(`${variable} (${path}): "${section}" is not a [section]`);
    for (const [key, value] of Object.entries(table)) {
      const known = placements.get(`${section}.${key}`);
      if (!known) {
        const secret = NAMES.find((name) => placementOf(name) === null && name.toLowerCase() === key.toLowerCase());
        throw new Error(
          secret
            ? `${variable} (${path}): ${secret} is a secret; set it in the environment or in a file ${secret}_FILE names`
            : `${variable} (${path}): [${section}] ${key} is not a setting; docs/deploy/README.md lists them`
        );
      }
      const text = tomlValue(variable, known.placement, value).trim();
      if (URL.canParse(text) && new URL(text).password) {
        throw new Error(`${variable} (${path}): [${section}] ${key} holds a password; set ${known.name} in the environment or in a file ${known.name}_FILE names`);
      }
      if (text) values.set(known.name, text);
    }
  }
  return values;
}

export class Settings {
  private constructor(
    private readonly values: Map<string, string>,
    private readonly file: string | null
  ) {}

  static load(environment: Source = process.env): Settings {
    const file = environment.ARTIFACTS_CONFIG?.trim() || null;
    const values = file ? readTOML("ARTIFACTS_CONFIG", file) : new Map<string, string>();
    for (const name of NAMES) {
      const direct = environment[name]?.trim();
      const fromFile = environment[`${name}_FILE`]?.trim();
      if (direct) values.set(name, direct);
      else if (fromFile) values.set(name, readFileSync(fromFile, "utf8").trim());
    }
    for (const [name, fallback] of [
      ["S3_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID"],
      ["S3_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY"],
      ["S3_SESSION_TOKEN", "AWS_SESSION_TOKEN"]
    ] as const) {
      const value = environment[fallback]?.trim();
      if (!values.has(name) && value) values.set(name, value);
    }
    const defaults = environment.ARTIFACTS_DEFAULTS?.trim();
    const configured = new Set(values.keys());
    for (const [name, value] of defaults ? readTOML("ARTIFACTS_DEFAULTS", defaults) : []) {
      const partner = PARTNERS.get(name);
      if (!configured.has(name) && !(partner && configured.has(partner))) values.set(name, value);
    }
    return new Settings(values, file);
  }

  get(name: SettingName): string | undefined {
    return this.values.get(name);
  }

  /** The value, or an error naming the variable and, for what is not secret, its place in the TOML file. */
  require(name: SettingName): string {
    const value = this.values.get(name);
    if (value !== undefined) return value;
    const placement = placementOf(name);
    const where = placement ? ` or [${placement.section}] ${placement.key} in ${this.file ?? "the file ARTIFACTS_CONFIG names"}` : ` or ${name}_FILE`;
    throw new Error(`${name} is not set: set the environment variable ${name}${where}`);
  }

  /** What the Worker reads from its environment, apart from the stores and the network. */
  workerEnv(): Omit<Env, "DB" | "BLOBS" | "STORE" | "FILES" | "NETWORK"> {
    const env = Object.fromEntries([...this.values].filter(([name]) => !SERVER_ONLY.has(name)));
    return { ...env, APP_ORIGIN: this.require("APP_ORIGIN"), CONTENT_ORIGIN: this.require("CONTENT_ORIGIN") };
  }

  s3Credentials(): Credentials | null {
    const accessKeyID = this.get("S3_ACCESS_KEY_ID");
    const secretAccessKey = this.get("S3_SECRET_ACCESS_KEY");
    if (!accessKeyID || !secretAccessKey) return null;
    return { accessKeyID, secretAccessKey, sessionToken: this.get("S3_SESSION_TOKEN") };
  }
}
