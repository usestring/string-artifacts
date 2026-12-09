// Operator commands for a self-hosted String Artifacts, against the stores STORE_URL and BLOBS_URL name, and the
// export and import that move an organization between any two instances over their API.
// A key's secret, or a password set-password made, is the only thing printed to stdout, so
// `KEY=$(bun src/cli.ts mint-key …)` captures it; export and import print a summary there as JSON, and
// set-password --sql its SQL.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { checkStores } from "./check";
import { randomPassword } from "./crypto_helpers";
import { API_KEY_PREFIX, assertUser, createService, mintKey, type KeyScope } from "./identity";
import { parseDomains } from "./login/admin_rule";
import { assertPublishableKey, parseSupabaseMethods } from "./login/supabase_settings";
import { migrateStores } from "./migrate";
import { BUN_PASSWORDS, type PasswordHasher } from "./password_hashing";
import { normalizedPassword, operatorPasswordSQL, passwordProblem, setPasswordAsOperator } from "./passwords";
import { reindexArtifacts } from "./search";
import { Settings } from "./settings";
import { openBlobs, openStore } from "./store/open";
import { checkSupabaseSignIn, setUpSupabase, type OIDCProvider, type SAMLProvider } from "./supabase_setup";
import { exportOrganization, importOrganization } from "./transfer";

const USAGE = `Usage: bun src/cli.ts <command>

  check
      Name the records and files STORE_URL and BLOBS_URL point at, connect to the database, and write, read
      and delete a test file; with AUTH_PROVIDER=supabase, also ask the project whether sign-in can work. On
      failure, exit 1 naming the setting to fix. The server runs the store checks at start.
  setup-supabase (--project-ref <ref> | --organization <slug> --name <name> --region <region>)
      [--methods <list>] [--rotate-signing-key] [--schema <name>] [--bucket <name>] [--json] [--dry-run]
      [--oidc-identifier <id> --oidc-issuer <url> --oidc-client-id <id> [--oidc-name <label>]]
      [--saml-metadata-url <url> | --saml-metadata-file <path>] [--saml-domain <domain> ...]
      Make a Supabase project, or the one --project-ref names, this server's sign-in, records and files through
      Supabase's Management API, with an access token in SUPABASE_ACCESS_TOKEN: APP_ORIGIN's callback on its
      Redirect URLs, an ES256 signing key, the S3 protocol, a private bucket, the providers given, then the
      migrations through the session pooler, with the password a new project gets or SUPABASE_DB_PASSWORD. An
      OpenID Connect provider's secret comes from SUPABASE_OIDC_CLIENT_SECRET. Prints the server's settings, or
      with --json everything it found and did; --dry-run changes nothing. Run again, it changes nothing more.
      Exits 1 while something it names stops sign-in or storage.
  migrate
      Apply the migrations the database has not recorded, and create the bucket or directory BLOBS_URL
      names if it is missing. Waits up to a minute for either store to come up.
  mint-key --email <address> [--name <name>] [--scope read|write] [--expires-days <days>]
      Create an API key that acts as that person, creating the person if need be. Keys are read-only
      unless --scope write; the key is printed once.
  set-password --email <address> [--sql]
      For password sign-in, the default, set that person's password, creating the person if need be: the
      password piped in on stdin, or with nothing piped, a new one, printed once. Their sessions end. With
      --sql, print SQL that does it instead, for a Worker's D1 database (docs/deploy/cloudflare.md).
  create-service --name <name> [--key <key name>] [--scope read|write] [--can-act-as]
      Create a service account, and with --key a key for it; --can-act-as lets the key send X-Act-As.
  reindex [--all]
      Index for search the text of every artifact not yet purged that the index lacks or holds an older
      version of, reading its files from BLOBS_URL; --all indexes every one again. The server's scheduled
      job does the same, 50 artifacts a run.
  export --url <app origin> --out <directory> [--include-events] [--since <time>]
      Export the team of the key's holder, one of its admins, from any instance: manifest.json and
      every file, each checked. Run again on the same directory, it carries on.
  import --url <app origin> --dir <directory>
      Import an export's directory into the team of the key's holder, one of its admins who may
      publish, with a write key. Run again on the same directory, it carries on.

export and import take the key in ARTIFACTS_KEY, or --key, which other users of this machine can see.
Settings come from the environment or ARTIFACTS_CONFIG (docs/deploy/README.md).`;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SERVICE_NAME = /^[a-z0-9][a-z0-9-]{1,39}$/;

export type Output = { out(line: string): void; err(line: string): void };

class UsageError extends Error {}

function scopeOf(value: string | undefined): KeyScope {
  if (value === undefined || value === "read" || value === "write") return value ?? "read";
  throw new UsageError(`--scope must be read or write; it is "${value}"`);
}

function expiryOf(value: string | undefined, now: Date): string | null {
  if (value === undefined) return null;
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new UsageError(`--expires-days must be a whole number of days; it is "${value}"`);
  return new Date(now.getTime() + Number(value) * 86_400_000).toISOString();
}

function options(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        email: { type: "string" },
        name: { type: "string" },
        key: { type: "string" },
        scope: { type: "string" },
        "expires-days": { type: "string" },
        "can-act-as": { type: "boolean" },
        all: { type: "boolean" },
        url: { type: "string" },
        out: { type: "string" },
        dir: { type: "string" },
        since: { type: "string" },
        "include-events": { type: "boolean" },
        "project-ref": { type: "string" },
        organization: { type: "string" },
        region: { type: "string" },
        methods: { type: "string" },
        schema: { type: "string" },
        bucket: { type: "string" },
        "rotate-signing-key": { type: "boolean" },
        "oidc-identifier": { type: "string" },
        "oidc-issuer": { type: "string" },
        "oidc-client-id": { type: "string" },
        "oidc-name": { type: "string" },
        "saml-metadata-url": { type: "string" },
        "saml-metadata-file": { type: "string" },
        "saml-domain": { type: "string", multiple: true },
        json: { type: "boolean" },
        "dry-run": { type: "boolean" },
        sql: { type: "boolean" }
      }
    }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

/**
 * What export, import and setup-supabase reach other systems with, besides their options: their variables, and for a
 * test, fetch and setup-supabase's migration; and what set-password reads from outside, stdin, and hashes with.
 */
export type Remote = {
  environment?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  migrate?: (storeURL: string) => Promise<string[]>;
  stdin?: () => Promise<string>;
  passwords?: PasswordHasher;
};

/** What was piped in; nothing from a terminal, which set-password does not wait on. */
const pipedInput = async () => (process.stdin.isTTY ? "" : Bun.stdin.text());

async function transfer(command: "export" | "import", values: ReturnType<typeof options>, output: Output, remote: Remote): Promise<void> {
  const url = values.url ?? "";
  if (!/^https?:\/\/[^/]/.test(url)) throw new UsageError(`${command} needs --url, the instance's app origin, such as https://artifacts.example.com`);
  const key = values.key ?? (remote.environment ?? process.env).ARTIFACTS_KEY;
  if (!key?.startsWith(API_KEY_PREFIX)) throw new UsageError(`${command} needs an API key of one of the team's admins, in ARTIFACTS_KEY or --key`);
  const connection = { url, key, say: output.err, fetch: remote.fetch };
  if (command === "export") {
    if (!values.out) throw new UsageError("export needs --out, the directory to write the export to");
    output.out(JSON.stringify(await exportOrganization(connection, { out: values.out, since: values.since, includeEvents: values["include-events"] })));
  } else {
    if (!values.dir) throw new UsageError("import needs --dir, the directory an export wrote");
    const result = await importOrganization(connection, { dir: values.dir });
    output.out(JSON.stringify({ import_id: result.import_id, organization_id: result.organization_id, status: result.status, ...result.summary }));
  }
}

/** The options setup-supabase takes, checked before it reaches Supabase. */
function setupOptions(values: ReturnType<typeof options>, settings: Settings, environment: Record<string, string | undefined>) {
  const token = environment.SUPABASE_ACCESS_TOKEN?.trim();
  if (!token) throw new UsageError("setup-supabase needs a Supabase access token in SUPABASE_ACCESS_TOKEN, from supabase.com/dashboard/account/tokens");
  const projectRef = values["project-ref"] ?? null;
  const create = projectRef === null ? { organization: values.organization ?? "", name: values.name ?? "", region: values.region ?? "" } : null;
  if (create && (!create.organization || !create.name || !create.region)) throw new UsageError("setup-supabase needs --project-ref, or --organization, --name and --region to create a project");
  let oidc: OIDCProvider | null = null;
  if (values["oidc-identifier"] ?? values["oidc-issuer"] ?? values["oidc-client-id"]) {
    const identifier = values["oidc-identifier"] ?? "";
    const clientSecret = environment.SUPABASE_OIDC_CLIENT_SECRET ?? "";
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(identifier) || !values["oidc-issuer"]?.startsWith("https://") || !values["oidc-client-id"] || !clientSecret) {
      throw new UsageError("an OpenID Connect provider needs --oidc-identifier (lowercase letters, digits, . _ -), an https --oidc-issuer, --oidc-client-id, and its secret in SUPABASE_OIDC_CLIENT_SECRET");
    }
    oidc = { identifier, name: values["oidc-name"] ?? identifier, issuer: values["oidc-issuer"], clientID: values["oidc-client-id"], clientSecret };
  }
  let saml: SAMLProvider | null = null;
  const domains = (values["saml-domain"] ?? []).map((domain) => domain.trim().toLowerCase());
  if (values["saml-metadata-url"] ?? values["saml-metadata-file"] ?? domains.length) {
    if (!domains.length || Boolean(values["saml-metadata-url"]) === Boolean(values["saml-metadata-file"])) {
      throw new UsageError("SAML needs --saml-metadata-url or --saml-metadata-file, one of them, and --saml-domain for each email domain it signs in");
    }
    saml = { metadataURL: values["saml-metadata-url"] ?? null, metadataXML: values["saml-metadata-file"] ? readFileSync(values["saml-metadata-file"], "utf8") : null, domains };
  }
  const schema = values.schema ?? "artifacts";
  if (!/^\w+$/.test(schema) || schema === "public") throw new UsageError(`--schema must be letters, digits and _, and not public, which the Data API serves; it is "${schema}"`);
  const bucket = values.bucket ?? "artifacts";
  if (!/^[a-z0-9][a-z0-9._-]{2,62}$/.test(bucket)) throw new UsageError(`--bucket must be 3 to 63 lowercase letters, digits, . _ and -; it is "${bucket}"`);
  return {
    token,
    projectRef,
    create,
    databasePassword: environment.SUPABASE_DB_PASSWORD || null,
    appOrigin: settings.require("APP_ORIGIN"),
    schema,
    bucket,
    methods: parseSupabaseMethods(values.methods ?? settings.get("AUTH_SUPABASE_METHODS")),
    oidc,
    saml,
    rotateSigningKey: values["rotate-signing-key"] ?? false,
    dryRun: values["dry-run"] ?? false
  };
}

async function setupSupabase(values: ReturnType<typeof options>, settings: Settings, output: Output, remote: Remote): Promise<number> {
  const report = await setUpSupabase(setupOptions(values, settings, remote.environment ?? process.env), {
    fetch: remote.fetch ?? fetch,
    say: output.err,
    migrate:
      remote.migrate ??
      (async (storeURL) => {
        const store = openStore(storeURL);
        try {
          return await migrateStores(store, null, output.err);
        } finally {
          await store.close();
        }
      })
  });
  if (values.json) output.out(JSON.stringify(report));
  else for (const [name, value] of Object.entries(report.settings)) output.out(`${name}=${value}`);
  for (const step of report.steps) output.err(`to do: ${step}`);
  for (const problem of report.problems) output.err(`problem: ${problem}`);
  return report.problems.length ? 1 : 0;
}

/**
 * set-password: the password piped in, once it meets the rules, or a new one shown once. An address outside
 * AUTH_ALLOWED_DOMAINS is refused, since it could never sign in. With no store, for --sql, it prints the SQL that sets
 * the password instead, and a new password goes to stderr, since the SQL has stdout.
 */
async function setPassword(values: ReturnType<typeof options>, settings: Settings, store: ReturnType<typeof openStore> | null, output: Output, remote: Remote, now: Date): Promise<void> {
  const email = values.email?.trim().toLowerCase() ?? "";
  if (!EMAIL.test(email)) throw new UsageError("set-password needs --email <address>");
  const allowed = parseDomains("AUTH_ALLOWED_DOMAINS", settings.get("AUTH_ALLOWED_DOMAINS") ?? "");
  if (allowed.length && !allowed.some((domain) => email.endsWith(`@${domain}`))) {
    throw new Error(`${email} is not at a domain AUTH_ALLOWED_DOMAINS lets sign in (${allowed.join(", ")})`);
  }
  // WHY: one line ending, as `echo` and a heredoc add, is not part of the password; anything else typed is.
  const piped = (await (remote.stdin ?? pipedInput)()).replace(/\r?\n$/, "");
  const generated = piped ? null : randomPassword();
  const password = normalizedPassword(piped || generated!);
  const problem = passwordProblem(password, email);
  if (problem) throw new Error(problem);
  const hasher = remote.passwords ?? BUN_PASSWORDS;
  if (!store) {
    const sql = await operatorPasswordSQL(hasher, email, password, now.toISOString());
    if (generated) output.err(`A password for ${email}, shown once:\n${generated}`);
    output.err(`Run the SQL below on the Worker's database, as \`bunx wrangler d1 execute DB --remote --file <file>\`, and ${email} signs in with it.`);
    output.out(sql);
    return;
  }
  await setPasswordAsOperator(store, hasher, email, password, now.toISOString());
  if (generated) {
    output.err(`A password for ${email}, who now signs in with it. It is shown once:`);
    output.out(generated);
  } else {
    output.err(`Set the password for ${email}.`);
  }
  const provider = settings.get("AUTH_PROVIDER");
  if (provider && provider !== "password") output.err(`AUTH_PROVIDER is "${provider}": nobody signs in with a password until it is password, or unset.`);
}

/** Runs one command and returns its exit code. */
export async function runCLI(argv: string[], settings: Settings, output: Output, remote: Remote = {}): Promise<number> {
  const [command, ...args] = argv;
  if (!command || command === "help" || command === "--help") {
    output.err(USAGE);
    return command ? 0 : 2;
  }
  if (!["check", "migrate", "mint-key", "set-password", "create-service", "reindex", "export", "import", "setup-supabase"].includes(command)) {
    output.err(`Unknown command "${command}"\n\n${USAGE}`);
    return 2;
  }
  let store: ReturnType<typeof openStore> | undefined;
  try {
    const values = options(args);
    if (command === "export" || command === "import") {
      await transfer(command, values, output, remote);
      return 0;
    }
    if (command === "setup-supabase") return await setupSupabase(values, settings, output, remote);
    const now = new Date();
    // A Worker's D1 database takes no connection from here, so --sql needs no STORE_URL.
    if (command === "set-password" && values.sql) {
      await setPassword(values, settings, null, output, remote, now);
      return 0;
    }
    const storeURL = settings.require("STORE_URL");
    store = openStore(storeURL);
    if (command === "check") {
      const blobsURL = settings.require("BLOBS_URL");
      await checkStores({ store, blobs: openBlobs(blobsURL, settings.s3Credentials()), storeURL, blobsURL }, output.err);
      if (settings.get("AUTH_PROVIDER") === "supabase") {
        const issuer = settings.require("AUTH_ISSUER").replace(/\/+$/, "");
        const key = assertPublishableKey(settings.get("AUTH_SUPABASE_PUBLISHABLE_KEY"));
        await checkSupabaseSignIn(issuer, key, parseSupabaseMethods(settings.get("AUTH_SUPABASE_METHODS")), remote.fetch ?? fetch, output.err);
      }
    } else if (command === "migrate") {
      const blobsURL = settings.get("BLOBS_URL");
      await migrateStores(store, blobsURL ? openBlobs(blobsURL, settings.s3Credentials()) : null, output.err);
    } else if (command === "reindex") {
      const blobs = openBlobs(settings.require("BLOBS_URL"), settings.s3Credentials());
      const { indexed, skipped } = await reindexArtifacts({ store, blobs }, values.all ?? false);
      const count = (n: number) => `${n} artifact${n === 1 ? "" : "s"}`;
      output.err(`Indexed ${count(indexed)}${skipped ? `; skipped ${count(skipped)} that changed while being read or failed, as logged above` : ""}.`);
    } else if (command === "mint-key") {
      const email = values.email?.trim().toLowerCase() ?? "";
      if (!EMAIL.test(email)) throw new UsageError("mint-key needs --email <address>");
      const scope = scopeOf(values.scope);
      const expiresAt = expiryOf(values["expires-days"], now);
      const person = await assertUser(store, email, "", now.toISOString());
      if (person.disabled_at) throw new Error(`${email} is disabled`);
      const name = values.name ?? "command line";
      const { secret } = await mintKey(store, { principalID: person.id, name, scope, canActAs: false, createdBy: person.id, expiresAt }, now.toISOString());
      output.err(`A ${scope} key "${name}" for ${email}${expiresAt ? `, expiring ${expiresAt}` : ""}. It is shown once:`);
      output.out(secret);
    } else if (command === "set-password") {
      await setPassword(values, settings, store, output, remote, now);
    } else {
      const name = values.name ?? "";
      if (!SERVICE_NAME.test(name)) throw new UsageError("create-service needs --name: 2 to 40 lowercase letters, digits and dashes");
      const service = await createService(store, name, now.toISOString());
      output.err(`Service account ${name} (${service.id}).`);
      if (values.key !== undefined) {
        const scope = scopeOf(values.scope);
        const canActAs = values["can-act-as"] ?? false;
        const { secret } = await mintKey(
          store,
          { principalID: service.id, name: values.key, scope, canActAs, createdBy: service.id, expiresAt: expiryOf(values["expires-days"], now) },
          now.toISOString()
        );
        output.err(`A ${scope} key "${values.key}"${canActAs ? " that may act for people" : ""}. It is shown once:`);
        output.out(secret);
      }
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    output.err(error instanceof UsageError ? `${message}\n\n${USAGE}` : `${command}: ${message}`);
    return error instanceof UsageError ? 2 : 1;
  } finally {
    await store?.close();
  }
}

if (import.meta.main) {
  const code = await runCLI(process.argv.slice(2), Settings.load(), {
    out: (line) => console.log(line),
    err: (line) => console.error(line)
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  });
  process.exit(code);
}
