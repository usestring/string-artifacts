import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Settings } from "./settings";

const directory = mkdtempSync(join(tmpdir(), "artifacts-settings-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function file(name: string, text: string): string {
  const path = join(directory, name);
  writeFileSync(path, text);
  return path;
}

const TOML = `
[domains]
app = "https://artifacts.example.com"
content = "https://artifacts-content.example.com"

[storage]
records = "postgres://artifacts@db:5432/artifacts"
files = "s3://artifacts?endpoint=http://s3:9000"

[auth]
provider = "oidc"
issuer = "https://login.example.com"
admin_rule = ["domain:example.com", "emails:ana@example.org"]
allowed_domains = ["example.com", "example.org"]
session_days = 2
members_publish = false

[limits]
megabytes = 50

[trash]
days = 7

[quotas]
bytes = 1073741824

[rate_limits]
sign_ins_per_minute = 10

[server]
trust_proxy = true
`;

describe("settings", () => {
  test("read the TOML file ARTIFACTS_CONFIG names, lists and numbers included", () => {
    const settings = Settings.load({ ARTIFACTS_CONFIG: file("artifacts.toml", TOML) });
    expect(settings.require("APP_ORIGIN")).toBe("https://artifacts.example.com");
    expect(settings.get("AUTH_ADMIN_RULE")).toBe("domain:example.com emails:ana@example.org");
    expect(settings.get("AUTH_ALLOWED_DOMAINS")).toBe("example.com,example.org");
    expect(settings.get("AUTH_SESSION_DAYS")).toBe("2");
    expect(settings.get("MEMBERS_PUBLISH")).toBe("false");
    expect(settings.get("MAX_MEGABYTES")).toBe("50");
    expect(settings.get("TRASH_DAYS")).toBe("7");
    expect(settings.get("QUOTA_BYTES")).toBe("1073741824");
    expect(settings.get("SIGN_INS_PER_MINUTE")).toBe("10");
    expect(settings.get("TRUST_PROXY")).toBe("true");
  });

  test("take the environment over the file, and a secret from the file its _FILE variable names", () => {
    const settings = Settings.load({
      ARTIFACTS_CONFIG: file("override.toml", TOML),
      APP_ORIGIN: "https://elsewhere.example.com",
      SIGNING_KEY_FILE: file("signing-key", "from-a-file\n"),
      AUTH_CLIENT_SECRET: "from-the-environment",
      AUTH_CLIENT_SECRET_FILE: file("client-secret", "ignored")
    });
    expect(settings.require("APP_ORIGIN")).toBe("https://elsewhere.example.com");
    expect(settings.require("SIGNING_KEY")).toBe("from-a-file");
    expect(settings.require("AUTH_CLIENT_SECRET")).toBe("from-the-environment");
  });

  test("put the defaults file ARTIFACTS_DEFAULTS names below ARTIFACTS_CONFIG and the environment", () => {
    const config = file("over-defaults.toml", '[domains]\napp = "https://artifacts.example.com"\ncontent = "https://artifacts-content.example.com"\n');
    const settings = Settings.load({
      ARTIFACTS_DEFAULTS: file("defaults.toml", '[domains]\napp = "http://app.localhost"\ncontent = "http://content.localhost"\n\n[server]\nport = 9000\nmigrate_on_start = true\n'),
      ARTIFACTS_CONFIG: config,
      PORT: "9100"
    });
    expect(settings.require("APP_ORIGIN")).toBe("https://artifacts.example.com");
    expect(settings.require("CONTENT_ORIGIN")).toBe("https://artifacts-content.example.com");
    expect(settings.get("PORT")).toBe("9100");
    expect(settings.get("MIGRATE_ON_START")).toBe("true");
    expect(() => settings.require("STORE_URL")).toThrow(`STORE_URL is not set: set the environment variable STORE_URL or [storage] records in ${config}`);
    expect(() => Settings.load({ ARTIFACTS_DEFAULTS: file("secret-defaults.toml", "[server]\nsigning_key = 'x'\n") })).toThrow(
      `ARTIFACTS_DEFAULTS (${join(directory, "secret-defaults.toml")}): SIGNING_KEY is a secret`
    );
  });

  test("never complete the origins or the stores from the defaults when one of the pair is set elsewhere", () => {
    const ARTIFACTS_DEFAULTS = join(import.meta.dir, "..", "deploy", "docker", "defaults.toml");
    const halfSet = Settings.load({ ARTIFACTS_DEFAULTS, APP_ORIGIN: "https://artifacts.example.com", STORE_URL: "postgres://artifacts@db:5432/artifacts" });
    expect(() => halfSet.require("CONTENT_ORIGIN")).toThrow("CONTENT_ORIGIN is not set");
    expect(() => halfSet.require("BLOBS_URL")).toThrow("BLOBS_URL is not set");
    expect(halfSet.get("MIGRATE_ON_START")).toBe("true");
    const fromFile = Settings.load({ ARTIFACTS_DEFAULTS, ARTIFACTS_CONFIG: file("files-only.toml", '[storage]\nfiles = "s3://artifacts"\n') });
    expect(fromFile.get("STORE_URL")).toBeUndefined();
    expect(fromFile.get("APP_ORIGIN")).toBe("http://app.artifacts.localhost:8787");
  });

  test("name a missing setting by its variable and its place in the file, an empty one included", () => {
    const settings = Settings.load({ ARTIFACTS_CONFIG: file("empty.toml", '[storage]\nfiles = "file:///data/blobs"\nrecords = ""\n') });
    expect(() => settings.require("STORE_URL")).toThrow(`STORE_URL is not set: set the environment variable STORE_URL or [storage] records in ${join(directory, "empty.toml")}`);
    expect(() => settings.require("SIGNING_KEY")).toThrow("SIGNING_KEY is not set: set the environment variable SIGNING_KEY or SIGNING_KEY_FILE");
  });

  test("refuse a key the file does not know, and a secret, which belongs in the environment", () => {
    expect(() => Settings.load({ ARTIFACTS_CONFIG: file("typo.toml", "[auth]\nprovder = 'oidc'\n") })).toThrow("[auth] provder is not a setting");
    expect(() => Settings.load({ ARTIFACTS_CONFIG: file("secret.toml", "[auth]\nsigning_key = 'x'\n") })).toThrow("SIGNING_KEY is a secret");
    expect(() => Settings.load({ ARTIFACTS_CONFIG: file("table.toml", "[auth]\nprovider = { name = 'oidc' }\n") })).toThrow("must be a string, number, true or false");
    const password = () => Settings.load({ ARTIFACTS_CONFIG: file("password.toml", "[storage]\nrecords = 'postgres://artifacts:hunter2@db/artifacts'\n") });
    expect(password).toThrow("[storage] records holds a password; set STORE_URL in the environment or in a file STORE_URL_FILE names");
    expect(password).not.toThrow("hunter2");
  });

  test("give the Worker its settings and keep the server's to itself, with AWS's names for the S3 keys", () => {
    const settings = Settings.load({
      APP_ORIGIN: "https://a.example.com",
      CONTENT_ORIGIN: "https://c.example.com",
      AUTH_PROVIDER: "github",
      TRASH_DAYS: "7",
      STORE_URL: "sqlite:artifacts.db",
      PORT: "9000",
      AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
      AWS_SECRET_ACCESS_KEY: "secret"
    });
    expect(settings.workerEnv()).toEqual({ APP_ORIGIN: "https://a.example.com", CONTENT_ORIGIN: "https://c.example.com", AUTH_PROVIDER: "github", TRASH_DAYS: "7" });
    expect(settings.s3Credentials()).toEqual({ accessKeyID: "AKIDEXAMPLE", secretAccessKey: "secret", sessionToken: undefined });
    expect(Settings.load({}).s3Credentials()).toBeNull();
  });
});
