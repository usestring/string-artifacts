// The Render Blueprint and the Railway template in deploy/, read the way each platform reads them: each service's
// environment, resolved from the references, generated secrets and prompts it declares. src/paas_templates.test.ts
// checks the settings both servers would start with; scripts/paas_smoke.sh runs them under compose.
//
//   bun scripts/paas_templates.ts check [--render-schema <file>] [--railway <template code>]
//   bun scripts/paas_templates.ts mirror <render|railway> <directory> --image <image> --app-port <port> --content-port <port>
//
// check validates render.yaml against Render's JSON Schema (fetched unless --render-schema names a copy) and
// template.json against the types of Railway's SDK, and with --railway compares the published template with the file.
// mirror writes a compose project that runs the template's services on this machine: the two servers, Postgres, and
// RustFS standing in for the bucket.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const PACKAGE = join(import.meta.dir, "..");
const RENDER_FILE = join(PACKAGE, "deploy/render/render.yaml");
const RAILWAY_FILE = join(PACKAGE, "deploy/railway/template.json");
const RENDER_SCHEMA = "https://render.com/schema/render.yaml.json";

type RenderEnvVar = {
  key: string;
  value?: string | number;
  generateValue?: boolean;
  sync?: boolean;
  fromDatabase?: { name: string; property: string };
  fromService?: { name: string; type: string; envVarKey?: string };
};
export type Blueprint = {
  services: { type: string; name: string; envVars?: RenderEnvVar[] }[];
  databases?: { name: string; databaseName?: string; user?: string; postgresMajorVersion?: string }[];
};

type RailwayVariable = { defaultValue?: string; isOptional?: boolean };
type RailwayService = {
  name: string;
  source?: { image?: string };
  deploy?: { healthcheckPath?: string | null };
  networking?: { serviceDomains?: Record<string, { port?: number }> };
  variables?: Record<string, RailwayVariable>;
};
export type RailwayTemplate = { services: Record<string, RailwayService>; buckets?: Record<string, { name: string }> };

export const readBlueprint = (): Blueprint => Bun.YAML.parse(readFileSync(RENDER_FILE, "utf8")) as Blueprint;
export const readRailwayTemplate = (): RailwayTemplate => JSON.parse(readFileSync(RAILWAY_FILE, "utf8"));

/** What the platform makes or the person deploying types, for which a test or a local run stands in. */
export type StandIns = {
  /** A web service's public host: Render's RENDER_EXTERNAL_URL after its `https://`, or Railway's RAILWAY_PUBLIC_DOMAIN. */
  publicHost(service: string): string;
  /** Railway's RAILWAY_PRIVATE_DOMAIN. */
  privateHost(service: string): string;
  /** Render's connectionString for a database. */
  connectionString(database: NonNullable<Blueprint["databases"]>[number]): string;
  /** A Railway bucket's variables: BUCKET, ENDPOINT, REGION, ACCESS_KEY_ID and SECRET_ACCESS_KEY. */
  bucket(name: string): Record<string, string>;
  /** Render's prompts for `sync: false`, and Railway's variables with no default. */
  answers: Record<string, string>;
};

/** The port Render gives a web service that sets none. */
export const RENDER_PORT = "10000";

function randomString(length: number, alphabet: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

/** Each Render web service's environment, as Render sets it on the Blueprint's first sync. */
export function renderEnvironments(blueprint: Blueprint, standIns: StandIns): Map<string, Record<string, string>> {
  const services = new Map(blueprint.services.filter((service) => service.type === "web").map((service) => [service.name, service]));
  const values = new Map<string, string>();
  const resolving = new Set<string>();

  function resolve(serviceName: string, key: string, from: string): string {
    const service = services.get(serviceName);
    if (!service) throw new Error(`${from} names a web service render.yaml does not declare: ${serviceName}`);
    if (key === "RENDER_EXTERNAL_URL") return `https://${standIns.publicHost(serviceName)}`;
    const declared = service.envVars?.find((candidate) => candidate.key === key);
    if (!declared) {
      if (key === "PORT") return RENDER_PORT;
      throw new Error(`${from} reads ${key}, which ${serviceName} does not set`);
    }
    const address = `${serviceName}.${key}`;
    const known = values.get(address);
    if (known !== undefined) return known;
    if (resolving.has(address)) throw new Error(`render.yaml's references through ${address} go round in a circle`);
    resolving.add(address);
    const resolved = value(serviceName, declared);
    resolving.delete(address);
    values.set(address, resolved);
    return resolved;
  }

  function value(service: string, variable: RenderEnvVar): string {
    const where = `${service}'s ${variable.key}`;
    if (variable.value !== undefined) return String(variable.value);
    if (variable.generateValue) return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
    if (variable.sync === false) {
      const answer = standIns.answers[variable.key];
      if (answer === undefined) throw new Error(`no answer for the prompt ${where}`);
      return answer;
    }
    if (variable.fromDatabase) {
      const database = blueprint.databases?.find((candidate) => candidate.name === variable.fromDatabase!.name);
      if (!database) throw new Error(`${where} names a database render.yaml does not declare: ${variable.fromDatabase.name}`);
      if (variable.fromDatabase.property !== "connectionString") throw new Error(`${where} reads ${variable.fromDatabase.property}, not connectionString`);
      return standIns.connectionString(database);
    }
    if (variable.fromService?.envVarKey) return resolve(variable.fromService.name, variable.fromService.envVarKey, where);
    throw new Error(`${where} is a kind of variable this reader does not know`);
  }

  return new Map(
    [...services.values()].map((service) => [
      service.name,
      {
        PORT: RENDER_PORT,
        RENDER_EXTERNAL_URL: `https://${standIns.publicHost(service.name)}`,
        ...Object.fromEntries((service.envVars ?? []).map((declared) => [declared.key, resolve(service.name, declared.key, `${service.name}'s ${declared.key}`)]))
      }
    ])
  );
}

const EXPRESSION = /\$\{\{\s*(.*?)\s*\}\}/g;
const REFERENCE = /^(?:(?:"([^"]+)"|([\w-]+))\.)?(\w+)$/;
const SECRET = /^secret\(\s*(\d+)?\s*(?:,\s*"([^"]*)")?\s*\)$/;
const DEFAULT_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** Each Railway service's environment, as a deploy of the template sets it, keyed by the service's name. */
export function railwayEnvironments(template: RailwayTemplate, standIns: StandIns): Map<string, Record<string, string>> {
  const services = new Map(Object.values(template.services).map((service) => [service.name, service]));
  const buckets = new Set(Object.values(template.buckets ?? {}).map((bucket) => bucket.name));
  const values = new Map<string, string>();
  const resolving = new Set<string>();

  function provided(service: RailwayService, name: string): string | undefined {
    if (name === "RAILWAY_PRIVATE_DOMAIN") return standIns.privateHost(service.name);
    if (name === "RAILWAY_PUBLIC_DOMAIN" && Object.keys(service.networking?.serviceDomains ?? {}).length) return standIns.publicHost(service.name);
    return undefined;
  }

  function resolve(serviceName: string, name: string, from: string): string {
    if (buckets.has(serviceName)) {
      const value = standIns.bucket(serviceName)[name];
      if (value === undefined) throw new Error(`${from} reads ${name}, which a bucket does not provide`);
      return value;
    }
    const service = services.get(serviceName);
    if (!service) throw new Error(`${from} names a service or bucket the template does not declare: ${serviceName}`);
    const key = `${serviceName}.${name}`;
    const known = values.get(key);
    if (known !== undefined) return known;
    const declared = service.variables?.[name];
    if (!declared) {
      const value = provided(service, name);
      if (value === undefined) throw new Error(`${from} reads ${key}, which is not set`);
      return value;
    }
    if (resolving.has(key)) throw new Error(`the template's references through ${key} go round in a circle`);
    resolving.add(key);
    const raw = declared.defaultValue ?? standIns.answers[name];
    if (raw === undefined) throw new Error(`no answer for ${key}, which has no default`);
    const value = raw.replace(EXPRESSION, (_, expression: string) => evaluate(service, expression, key));
    resolving.delete(key);
    values.set(key, value);
    return value;
  }

  function evaluate(service: RailwayService, expression: string, from: string): string {
    const secret = SECRET.exec(expression);
    if (secret) return randomString(Number(secret[1] ?? 32), secret[2] ?? DEFAULT_ALPHABET);
    const reference = REFERENCE.exec(expression);
    if (!reference) throw new Error(`${from} holds \${{${expression}}}, which this reader does not know`);
    return resolve(reference[1] ?? reference[2] ?? service.name, reference[3], from);
  }

  return new Map(
    [...services.values()].map((service) => [
      service.name,
      Object.fromEntries(Object.keys(service.variables ?? {}).map((name) => [name, resolve(service.name, name, `${service.name}'s ${name}`)]))
    ])
  );
}

/** The service in each template that serves each host. */
export const SERVERS = {
  render: { app: "string-artifacts", content: "string-artifacts-content" },
  railway: { app: "String Artifacts", content: "String Artifacts Content" }
} as const;

export type PlatformName = keyof typeof SERVERS;

async function checkRenderSchema(schemaFile: string | undefined): Promise<string[]> {
  const { default: Ajv2020 } = await import("ajv/dist/2020");
  const schema = schemaFile ? JSON.parse(readFileSync(schemaFile, "utf8")) : await fetch(RENDER_SCHEMA).then((response) => {
    if (!response.ok) throw new Error(`${RENDER_SCHEMA}: HTTP ${response.status}`);
    return response.json();
  });
  // WHY: the schema's one format is uri, which ajv knows only with ajv-formats; Render accepts any string there.
  const validate = new Ajv2020({ allErrors: true, strict: false, formats: { uri: true } }).compile(schema);
  if (validate(readBlueprint())) return [];
  return (validate.errors ?? []).map((error) => `render.yaml${error.instancePath || "/"} ${error.message}`);
}

/** Type-checks template.json as an object literal against the shape the Railway SDK gives an environment's config. */
async function checkRailwayTypes(): Promise<string[]> {
  const { default: ts } = await import("typescript");
  const file = join(PACKAGE, "deploy/railway/template.check.ts");
  const source = [
    'import type { BucketConfig, EnvironmentConfig, ServiceConfig } from "railway/iac";',
    "type Template = Omit<EnvironmentConfig, 'services' | 'buckets'> & {",
    "  services: Record<string, ServiceConfig & { name: string; icon?: string | null }>;",
    "  buckets?: Record<string, BucketConfig & { name: string }>;",
    "};",
    `export const template = (${readFileSync(RAILWAY_FILE, "utf8")}) satisfies Template;`
  ].join("\n");
  const options: import("typescript").CompilerOptions = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: []
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  host.getSourceFile = (name, language, ...rest) => (name === file ? ts.createSourceFile(name, source, language) : getSourceFile(name, language, ...rest));
  host.fileExists = (name) => name === file || fileExists(name);
  host.readFile = (name) => (name === file ? source : readFile(name));
  const program = ts.createProgram([file], options, host);
  return ts.getPreEmitDiagnostics(program).map((diagnostic) => `template.json: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`);
}

/** What a published template holds that the file decides, by service and bucket name, each as one comparable line. */
function comparable(template: RailwayTemplate): Map<string, string> {
  const facts = new Map<string, string>();
  for (const service of Object.values(template.services)) {
    facts.set(`${service.name} image`, JSON.stringify(service.source?.image ?? null));
    facts.set(`${service.name} healthcheckPath`, JSON.stringify(service.deploy?.healthcheckPath ?? null));
    facts.set(`${service.name} domain ports`, JSON.stringify(Object.values(service.networking?.serviceDomains ?? {}).map((domain) => domain.port ?? null)));
    for (const [name, variable] of Object.entries(service.variables ?? {})) {
      facts.set(`${service.name} ${name}`, JSON.stringify({ defaultValue: variable.defaultValue ?? null, isOptional: variable.isOptional ?? false }));
    }
  }
  for (const bucket of Object.values(template.buckets ?? {})) facts.set(`bucket ${bucket.name}`, "present");
  return facts;
}

async function checkPublished(code: string): Promise<string[]> {
  const response = await fetch("https://backboard.railway.com/graphql/v2", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: "query ($code: String!) { template(code: $code) { serializedConfig } }", variables: { code } })
  });
  if (!response.ok) return [`Railway's API answered HTTP ${response.status}`];
  const body = (await response.json()) as { data?: { template?: { serializedConfig: RailwayTemplate } }; errors?: { message: string }[] };
  const published = body.data?.template?.serializedConfig;
  if (!published) return [`Railway has no template ${code}: ${body.errors?.[0]?.message ?? "no serializedConfig"}`];
  const want = comparable(readRailwayTemplate());
  const have = comparable(published);
  return [...new Set([...want.keys(), ...have.keys()])].flatMap((fact) =>
    want.get(fact) === have.get(fact) ? [] : [`template ${code} differs at ${fact}: published ${have.get(fact) ?? "nothing"}, file ${want.get(fact) ?? "nothing"}`]
  );
}

/** A compose project running the template's services on this machine, with the platform's parts stood in for. */
export function mirror(platform: PlatformName, options: { image: string; appPort: number; contentPort: number }): { compose: string; env: Record<string, Record<string, string>> } {
  const servers = SERVERS[platform];
  const hosts: Record<string, string> = { [servers.app]: `app.artifacts.localhost:${options.appPort}`, [servers.content]: `content.artifacts.localhost:${options.contentPort}` };
  const secret = randomString(32, "abcdef0123456789");
  const bucketName = `files-${randomString(8, "abcdefghijklmnopqrstuvwxyz0123456789")}`;
  const postgres: Record<string, string> = { POSTGRES_USER: "artifacts", POSTGRES_PASSWORD: randomString(24, "abcdef0123456789"), POSTGRES_DB: "artifacts" };
  let postgresImage = "postgres:18";
  const standIns: StandIns = {
    publicHost: (service) => hosts[service],
    privateHost: (service) => service.toLowerCase().replaceAll(" ", "-"),
    connectionString: (database) => {
      postgres.POSTGRES_USER = database.user ?? database.name;
      postgres.POSTGRES_DB = database.databaseName ?? database.name;
      postgresImage = `postgres:${database.postgresMajorVersion ?? "18"}`;
      // WHY: Render's internal connection string names no port.
      return `postgresql://${postgres.POSTGRES_USER}:${postgres.POSTGRES_PASSWORD}@postgres/${postgres.POSTGRES_DB}`;
    },
    bucket: () => ({ BUCKET: bucketName, ENDPOINT: "http://s3:9000", REGION: "auto", ACCESS_KEY_ID: "mirror", SECRET_ACCESS_KEY: secret }),
    answers: {
      AUTH_PROVIDER: "github",
      AUTH_CLIENT_ID: "smoke-client",
      AUTH_CLIENT_SECRET: "smoke-secret",
      AUTH_BOOTSTRAP_ADMINS: "smoke@example.com",
      // An R2-style bucket by path, as a Render deploy is given one.
      BLOBS_URL: "s3://files?endpoint=http://s3:9000&region=auto",
      S3_ACCESS_KEY_ID: "mirror",
      S3_SECRET_ACCESS_KEY: secret
    }
  };
  const template = platform === "railway" ? readRailwayTemplate() : null;
  const environments = template ? railwayEnvironments(template, standIns) : renderEnvironments(readBlueprint(), standIns);
  if (template) {
    const service = Object.values(template.services).find((candidate) => candidate.name === "Postgres");
    const database = environments.get("Postgres");
    if (!service?.source?.image || !database) throw new Error("template.json has no Postgres service with an image");
    for (const name of Object.keys(postgres)) postgres[name] = database[name];
    // WHY: Railway's image is the official one with TLS added, so its tag is the official image's major version.
    postgresImage = `postgres:${service.source.image.split(":").at(-1)}`;
  }
  const env: Record<string, Record<string, string>> = { postgres };
  for (const [role, service] of Object.entries(servers)) {
    const values = environments.get(service);
    if (!values) throw new Error(`the ${platform} template has no service ${service}`);
    // WHY: the platform ends TLS in front of the service; on this machine each host is plain http.
    env[role] = Object.fromEntries(
      Object.entries(values).map(([name, value]) => [name, Object.values(hosts).reduce((plain, host) => plain.replaceAll(`https://${host}`, `http://${host}`), value)])
    );
  }
  const port = (role: "app" | "content") => env[role].PORT ?? RENDER_PORT;
  const server = (role: "app" | "content", hostPort: number) => [
    `  ${role}:`,
    `    image: ${options.image}`,
    `    env_file: ${role}.env`,
    `    ports: ["${hostPort}:${port(role)}"]`,
    "    depends_on:",
    "      postgres: { condition: service_healthy }",
    "      bucket: { condition: service_completed_successfully }"
  ];
  const compose = [
    "services:",
    "  postgres:",
    `    image: ${postgresImage}`,
    "    env_file: postgres.env",
    `    healthcheck: { test: ["CMD", "pg_isready", "-U", "${postgres.POSTGRES_USER}", "-d", "${postgres.POSTGRES_DB}"], interval: 2s, retries: 30 }`,
    "  s3:",
    "    image: rustfs/rustfs:1.0.3",
    // WHY: a Railway bucket is addressed by virtual host, so the bucket's name is a host on this network too.
    `    environment: { RUSTFS_ACCESS_KEY: mirror, RUSTFS_SECRET_KEY: ${secret}, RUSTFS_SERVER_DOMAINS: s3 }`,
    `    networks: { default: { aliases: ["${bucketName}.s3"] } }`,
    '    healthcheck: { test: ["CMD", "curl", "-fs", "-o", "/dev/null", "http://127.0.0.1:9000/health"], interval: 2s, retries: 30 }',
    // WHY: on both platforms the bucket exists before the servers start, and two servers creating it at once on an
    // empty RustFS can have their first write refused.
    "  bucket:",
    `    image: ${options.image}`,
    "    env_file: app.env",
    `    command: ["-e", "const { Settings } = await import('./src/settings.ts'); const { openBlobs } = await import('./src/store/open.ts'); const settings = Settings.load(); await openBlobs(settings.require('BLOBS_URL'), settings.s3Credentials()).ensureBucket()"]`,
    "    depends_on: { s3: { condition: service_healthy } }",
    ...server("app", options.appPort),
    ...server("content", options.contentPort),
    ""
  ].join("\n");
  return { compose, env };
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "check") {
    const { values } = parseArgs({ args: rest, options: { "render-schema": { type: "string" }, railway: { type: "string" } } });
    const problems = [...(await checkRenderSchema(values["render-schema"])), ...(await checkRailwayTypes())];
    if (values.railway) problems.push(...(await checkPublished(values.railway)));
    for (const problem of problems) console.error(problem);
    if (problems.length) process.exit(1);
    console.log(`ok   render.yaml matches Render's schema and template.json the Railway SDK's types${values.railway ? `, and template ${values.railway} matches the file` : ""}`);
    return;
  }
  if (command === "mirror") {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { image: { type: "string" }, "app-port": { type: "string" }, "content-port": { type: "string" } } });
    const [platform, directory] = positionals;
    if ((platform !== "render" && platform !== "railway") || !directory || !values.image || !values["app-port"] || !values["content-port"]) {
      throw new Error("usage: bun scripts/paas_templates.ts mirror <render|railway> <directory> --image <image> --app-port <port> --content-port <port>");
    }
    const { compose, env } = mirror(platform, { image: values.image, appPort: Number(values["app-port"]), contentPort: Number(values["content-port"]) });
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "docker-compose.yml"), compose);
    for (const [name, values] of Object.entries(env)) {
      writeFileSync(join(directory, `${name}.env`), Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
    }
    return;
  }
  throw new Error("usage: bun scripts/paas_templates.ts check [--render-schema <file>] [--railway <code>] | mirror <render|railway> <directory> …");
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
