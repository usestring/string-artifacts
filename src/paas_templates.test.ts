import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  RENDER_PORT,
  SERVERS,
  railwayEnvironments,
  readBlueprint,
  readRailwayTemplate,
  renderEnvironments,
  type PlatformName,
  type StandIns
} from "../scripts/paas_templates";
import { assertConfig } from "./config";
import { assertSignIn } from "./server";
import { Settings, type SettingName } from "./settings";
import { openBlobs, openStore } from "./store/open";

const DEFAULTS = join(import.meta.dir, "../deploy/docker/defaults.toml");

const standIns: StandIns = {
  publicHost: (service) => `${service.toLowerCase().replaceAll(" ", "-")}.platform.example`,
  privateHost: (service) => `${service.toLowerCase().replaceAll(" ", "-")}.internal`,
  connectionString: (database) => `postgresql://${database.user}:password@${database.name}.internal/${database.databaseName}`,
  bucket: (name) => ({ BUCKET: `${name}-abc123`, ENDPOINT: "https://storage.example", REGION: "auto", ACCESS_KEY_ID: "access", SECRET_ACCESS_KEY: "secret" }),
  answers: {
    AUTH_PROVIDER: "github",
    AUTH_CLIENT_ID: "client",
    AUTH_CLIENT_SECRET: "client-secret",
    AUTH_BOOTSTRAP_ADMINS: "admin@example.com",
    BLOBS_URL: "s3://files?endpoint=https://account.r2.cloudflarestorage.com&region=auto",
    S3_ACCESS_KEY_ID: "access",
    S3_SECRET_ACCESS_KEY: "secret"
  }
};

const environments: Record<PlatformName, Map<string, Record<string, string>>> = {
  render: renderEnvironments(readBlueprint(), standIns),
  railway: railwayEnvironments(readRailwayTemplate(), standIns)
};

/** The settings a server started with this environment reads, after the image's defaults. */
function serverSettings(env: Record<string, string>): Settings {
  return Settings.load({ ...env, ARTIFACTS_DEFAULTS: DEFAULTS });
}

/** What a platform reads itself, which the server ignores. */
const PLATFORM_VARIABLES = new Set(["RENDER_EXTERNAL_URL", "RAILWAY_DEPLOYMENT_DRAINING_SECONDS"]);

for (const platform of ["render", "railway"] as const) {
  describe(platform, () => {
    const app = environments[platform].get(SERVERS[platform].app)!;
    const content = environments[platform].get(SERVERS[platform].content)!;

    test("each host's server starts with the settings the template gives it", async () => {
      for (const env of [app, content]) {
        const settings = serverSettings(env);
        assertSignIn(settings);
        expect(settings.require("STORE_URL")).toStartWith("postgresql://");
        const store = openStore("sqlite::memory:");
        const config = assertConfig({
          ...settings.workerEnv(),
          SIGNING_KEY: settings.require("SIGNING_KEY"),
          STORE: store,
          FILES: openBlobs(settings.require("BLOBS_URL"), settings.s3Credentials())
        });
        expect(config.auth.provider).toBe("github");
        await store.close();
      }
    });

    test("serves the app from one service and artifact pages from the other, each at its own address", () => {
      const origin = (service: string) => `https://${standIns.publicHost(service)}`;
      for (const env of [app, content]) {
        expect(env.APP_ORIGIN).toBe(origin(SERVERS[platform].app));
        expect(env.CONTENT_ORIGIN).toBe(origin(SERVERS[platform].content));
      }
    });

    test("both servers share every setting, the signing key and the stores included", () => {
      const appSettings = serverSettings(app);
      const contentSettings = serverSettings(content);
      for (const name of new Set([...Object.keys(app), ...Object.keys(content)])) {
        expect([name, contentSettings.get(name as SettingName)]).toEqual([name, appSettings.get(name as SettingName)]);
      }
      expect(app.SIGNING_KEY.length).toBeGreaterThanOrEqual(43);
    });

    test("names only settings the server reads, or the platform's own", () => {
      for (const name of new Set([...Object.keys(app), ...Object.keys(content)])) {
        const read = Settings.load({ [name]: "probe" }).get(name as SettingName) === "probe";
        expect([name, read || PLATFORM_VARIABLES.has(name)]).toEqual([name, true]);
      }
    });
  });
}

test("Render asks only for the bucket and sign-in, and generates the signing key", () => {
  const app = readBlueprint().services.find((service) => service.name === SERVERS.render.app)!;
  const prompted = app.envVars!.filter((variable) => variable.sync === false).map((variable) => variable.key);
  expect(prompted.sort()).toEqual(["AUTH_BOOTSTRAP_ADMINS", "AUTH_CLIENT_ID", "AUTH_CLIENT_SECRET", "AUTH_PROVIDER", "BLOBS_URL", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]);
  expect(app.envVars!.find((variable) => variable.key === "SIGNING_KEY")).toEqual({ key: "SIGNING_KEY", generateValue: true });
  expect(environments.render.get(SERVERS.render.app)!.PORT).toBe(RENDER_PORT);
});

test("Railway asks only for the sign-in client and the first admin, and makes the database, bucket and key", () => {
  const services = Object.values(readRailwayTemplate().services);
  const asked = services.flatMap((service) =>
    Object.entries(service.variables ?? {}).flatMap(([name, variable]) => (variable.defaultValue === undefined ? [`${service.name}.${name}`] : []))
  );
  expect(asked.sort()).toEqual(["String Artifacts.AUTH_BOOTSTRAP_ADMINS", "String Artifacts.AUTH_CLIENT_ID", "String Artifacts.AUTH_CLIENT_SECRET"]);
  const app = readRailwayTemplate().services["string-artifacts"];
  expect(app.variables!.SIGNING_KEY.defaultValue).toStartWith("${{secret(");
  expect(environments.railway.get(SERVERS.railway.app)!.STORE_URL).toBe(environments.railway.get("Postgres")!.DATABASE_URL);
  expect(environments.railway.get(SERVERS.railway.app)!.BLOBS_URL).toBe("s3://Files-abc123?endpoint=https://storage.example&region=auto&path_style=false");
});

test("Railway's reader refuses a reference to a service the template does not declare", () => {
  const template = readRailwayTemplate();
  template.services["string-artifacts"].variables!.STORE_URL.defaultValue = "${{Postgress.DATABASE_URL}}";
  expect(() => railwayEnvironments(template, standIns)).toThrow("names a service or bucket the template does not declare: Postgress");
});

test("Render's reader refuses a reference to a variable the other service does not set", () => {
  const blueprint = readBlueprint();
  blueprint.services.find((service) => service.name === SERVERS.render.content)!.envVars!.find((variable) => variable.key === "SIGNING_KEY")!.fromService!.envVarKey = "SIGNING_KEYS";
  expect(() => renderEnvironments(blueprint, standIns)).toThrow("reads SIGNING_KEYS, which string-artifacts does not set");
});
