import { describe, expect, test } from "bun:test";

import { loadSpec, type Operation, type Parameter, type Schema } from "../sdks/spec";
import { CREATES, findRoute, ROUTES, type Route } from "./api";
import { TOOLS_BY_NAME, UNCLAIMED_INPUT } from "./tools";
import { UNCLAIMED_PATH } from "./unclaimed";
import packageJSON from "../package.json";

const spec = await loadSpec();
/** Every operation but the one that takes no key, which runs no tool. */
const keyed = spec.operations.filter((operation): operation is Operation & { tool: string } => operation.tool !== null);

/** Tool arguments an operation never sends, and why. */
const NOT_SENT: Record<string, string[]> = {
  // The version route names the artifact in its path, and a new artifact has no version to expect.
  publish_artifact: ["artifact_id", "expected_version"],
  // project_id files a new artifact; a new version stays where it is.
  publish_version: ["project_id"],
  // The same two, for an import and an import as a new version.
  import_url: ["artifact_id", "expected_version"],
  import_version: ["project_id"],
  // REST sends the file's bytes as the body, where MCP sends base64 in content.
  import_file: ["content"],
  // REST sends the file's bytes as the body, where MCP sends content in its encoding.
  write_data_file: ["content", "encoding"],
  // A document added to a collection gets its id from the server, and has no version to expect.
  add_state: ["doc_id", "expected_version"],
  // Replacing names the entry in its path, and a new entry has no version to expect.
  create_entry: ["artifact_id", "expected_version"],
  // project_id files a new entry; a replaced one stays where it is.
  write_entry: ["project_id"]
};

/** Arguments a route passes that its tool reads without declaring them. */
const UNDECLARED: Record<string, string[]> = {
  reply_to_comment: ["artifact_id"],
  resolve_comment: ["artifact_id"],
  reopen_comment: ["artifact_id"],
  delete_comment: ["artifact_id"],
  import_file: ["bytes"],
  write_data_file: ["bytes"]
};

type Input = { name: string; location: "path" | "query" | "body"; arg: string; schema: Schema; required: boolean };

/** One schema a value may take, without the null an optional field allows. */
const single = (schema: Schema): Schema => spec.resolve(spec.nonNull(spec.resolve(schema)).schema);

/** A value for an input that no other input of the call shares, so where it lands in the arguments shows where it went. */
function sample(input: Input, index: number): unknown {
  const schema = single(input.schema);
  if (schema.enum) return schema.enum[0];
  switch (schema.type) {
    case "integer":
    case "number":
      return 100 + index;
    case "boolean":
      return true;
    case "array":
      return [`${input.name}-${index}`];
    case "object":
      return { [input.name]: index };
    default:
      return input.name === "path" ? `dir/file-${index}.txt` : `${input.name}-${index}`;
  }
}

function inputsOf(operation: Operation): Input[] {
  const fromParameters = operation.parameters
    .filter((parameter): parameter is Parameter & { in: "path" | "query" } => parameter.in !== "header" && !parameter["x-tool"])
    .map((parameter) => ({ name: parameter.name, location: parameter.in, arg: parameter["x-arg"] ?? parameter.name, schema: parameter.schema, required: parameter.in === "path" || !!parameter.required }));
  if (!operation.body) return fromParameters;
  const { properties, required } = spec.flatten(operation.body);
  const fromBody = Object.entries(properties).map(([name, schema]) => ({ name, location: "body" as const, arg: name, schema, required: required.includes(name) }));
  return [...fromParameters, ...fromBody];
}

type Call = { url: URL; route: Route | undefined; args: Record<string, unknown> };

/** The request an operation documents, with a sample of every input, routed as handleAPI routes it. */
function call(operation: Operation, extraQuery: Record<string, string> = {}): Call & { values: Map<Input, unknown> } {
  const values = new Map(inputsOf(operation).map((input, index) => [input, sample(input, index)]));
  const pathValues: Record<string, unknown> = {};
  const query = new URLSearchParams(extraQuery);
  const body: Record<string, unknown> = {};
  for (const [input, value] of values) {
    if (input.location === "path") pathValues[input.name] = value;
    else if (input.location === "query") query.set(input.name, String(value));
    else body[input.name] = value;
  }
  const url = new URL(`https://artifacts.test${spec.fill(operation.path, pathValues)}${query.size ? `?${query}` : ""}`);
  const { route } = findRoute(operation.method, url);
  const match = url.pathname.match(route?.pattern ?? /$^/);
  const args = route && match ? route.args(match, url, body, operation.raw ? new Uint8Array([1, 2, 3]) : null) : {};
  return { url, route, args, values };
}

function at(args: Record<string, unknown>, arg: string): unknown {
  return arg.split(".").reduce<unknown>((value, name) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined), args);
}

/** What a JSON Schema says a value is, enough to tell two of them apart. */
function shape(schema: Record<string, unknown>): { type: unknown; enum?: string[] } {
  const enumValues = Array.isArray(schema.enum) ? [...(schema.enum as string[])].sort() : undefined;
  return { type: schema.type, ...(enumValues ? { enum: enumValues } : {}) };
}

describe("openapi.yaml", () => {
  test("names every operation once, each running a tool the server has", () => {
    const ids = spec.operations.map((operation) => operation.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const operation of keyed) expect(TOOLS_BY_NAME.has(operation.tool), `${operation.operationId} runs ${operation.tool}`).toBe(true);
  });

  test("documents every route in src/api.ts, and nothing else", () => {
    const reached = new Set<Route>();
    for (const operation of keyed) {
      const { route } = call(operation);
      expect(route?.tool, `${operation.method} ${operation.path}`).toBe(operation.tool);
      if (route) reached.add(route);
      for (const parameter of operation.parameters.filter((each) => each["x-tool"])) {
        const variant = call(operation, { [parameter.name]: String(parameter.schema.enum?.[0]) });
        expect(variant.route?.tool, `${operation.method} ${operation.path}?${parameter.name}`).toBe(parameter["x-tool"]);
        if (variant.route) reached.add(variant.route);
      }
    }
    const missing = ROUTES.filter((route) => !reached.has(route)).map((route) => `${route.method} ${route.pattern} (${route.tool})`);
    expect(missing).toEqual([]);
  });

  test("sends each input it documents to the tool under the name it gives", () => {
    for (const operation of keyed) {
      const { args, values } = call(operation);
      for (const [input, value] of values) expect(at(args, input.arg), `${operation.operationId}: ${input.location} ${input.name}`).toEqual(value);
      expect(args, `${operation.operationId} sets its fixed arguments`).toMatchObject(operation.fixedArgs);
    }
  });

  test("documents every argument each tool takes, with the type and required flag the tool gives it", () => {
    for (const operation of keyed) {
      const tool = TOOLS_BY_NAME.get(operation.tool);
      if (!tool) continue;
      const declared = (tool.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
      const { args, values } = call(operation);
      const sent = Object.keys(args).filter((name) => args[name] !== undefined);
      const skipped = NOT_SENT[operation.operationId] ?? [];
      expect(Object.keys(declared).filter((name) => !sent.includes(name) && !skipped.includes(name)), `${operation.operationId} leaves out`).toEqual([]);
      expect(sent.filter((name) => !(name in declared) && !(UNDECLARED[operation.operationId] ?? []).includes(name)), `${operation.operationId} sends`).toEqual([]);
      const required = (tool.inputSchema.required ?? []) as string[];
      for (const input of values.keys()) {
        if (input.arg.includes(".") || !declared[input.arg]) continue;
        const documented = single(input.schema) as Record<string, unknown>;
        expect(shape(documented), `${operation.operationId}: ${input.name}`).toEqual(shape(declared[input.arg]));
        if (required.includes(input.arg)) expect(input.required, `${operation.operationId}: ${input.name} is required`).toBe(true);
      }
    }
  });

  test("marks as idempotent exactly the operations whose tool is safe to call twice", () => {
    for (const operation of keyed) {
      const tools = [operation.tool, ...operation.parameters.flatMap((parameter) => (parameter["x-tool"] ? [parameter["x-tool"]] : []))];
      for (const name of tools) {
        const annotations = TOOLS_BY_NAME.get(name)?.annotations;
        expect(operation.idempotent, `${operation.operationId} (${name})`).toBe(!!annotations && (annotations.readOnlyHint || annotations.idempotentHint === true));
      }
    }
  });

  test("answers each operation with the status the server sends", () => {
    for (const operation of keyed) {
      expect(operation.status, operation.operationId).toBe(operation.method === "POST" && CREATES.has(operation.tool) ? 201 : 200);
    }
  });

  test("is versioned with the server", () => {
    expect(spec.version).toBe(packageJSON.version);
  });
});

describe("the operation that takes no key", () => {
  const keyless = spec.operations.filter((operation) => operation.tool === null);

  test("is publish_unclaimed alone, sent with no key to the path worker.ts answers before reading one", () => {
    expect(keyless.map((operation) => [operation.operationId, operation.method, operation.path])).toEqual([["publish_unclaimed", "POST", UNCLAIMED_PATH]]);
    expect(spec.document.paths[UNCLAIMED_PATH].post).toMatchObject({ security: [] });
    expect(findRoute("POST", new URL(`https://artifacts.test${UNCLAIMED_PATH}`)).candidates).toEqual([]);
  });

  test("documents what it takes, with the type and required flag UNCLAIMED_INPUT gives each, and answers 201", () => {
    const [operation] = keyless;
    if (!operation.body) throw new Error("publish_unclaimed documents no body");
    const { properties, required } = spec.flatten(operation.body);
    const declared = UNCLAIMED_INPUT.properties as Record<string, Record<string, unknown>>;
    expect(Object.keys(properties).sort()).toEqual(Object.keys(declared).sort());
    for (const [name, schema] of Object.entries(properties)) expect(shape(single(schema) as Record<string, unknown>), name).toEqual(shape(declared[name]));
    expect([...required].sort()).toEqual([...UNCLAIMED_INPUT.required].sort());
    expect([operation.status, operation.idempotent, operation.parameters]).toEqual([201, false, []]);
  });
});
