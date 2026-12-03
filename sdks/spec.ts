// The OpenAPI document at ../openapi.yaml and the part of JSON Schema it uses: enough to resolve references,
// find the operation a request is for, and check a value against a schema. The route test, the type generator
// and the contract suite's proxy all read the spec through here, so they agree on what it says.
import { join } from "node:path";

export type Schema = {
  $ref?: string;
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  allOf?: Schema[];
  anyOf?: Schema[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  description?: string;
  /** A schema each SDK models by hand, which codegen leaves out. */
  "x-sdk-handwritten"?: boolean;
};

export type Parameter = { name: string; in: "path" | "query" | "header"; required?: boolean; schema: Schema; "x-arg"?: string; "x-tool"?: string };

export type Operation = {
  method: string;
  path: string;
  operationId: string;
  /** The tool it runs; null for the operation that takes no key, which runs none and no SDK table lists. */
  tool: string | null;
  resourceType?: string;
  /** Tool arguments the route sets itself: x-args, and x-resource-type as resource_type. */
  fixedArgs: Record<string, unknown>;
  /** Safe to send again after a failure the server may have acted on: x-idempotent. */
  idempotent: boolean;
  parameters: Parameter[];
  /** The JSON body's schema; undefined for an operation that takes none. */
  body?: Schema;
  bodyRequired: boolean;
  /** The body is the raw bytes of a file. */
  raw: boolean;
  /** The success status and its schema. */
  status: number;
  response: Schema;
};

type Document = {
  info: { version: string };
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Schema>; parameters: Record<string, Parameter>; responses: Record<string, { content?: Record<string, { schema: Schema }> }> };
};

const METHODS = ["get", "post", "put", "patch", "delete"];

/** Path parameters that may hold slashes; every other one is a single segment. */
const MULTI_SEGMENT = new Set(["path"]);

/** The JSON Schema keywords validate understands. Any other is refused, so the spec cannot outgrow the check. */
const KEYWORDS = new Set([
  "$ref",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "allOf",
  "anyOf",
  "pattern",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "description",
  "contentMediaType"
]);

function checkKeywords(schema: Schema, at: string): void {
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key) && !key.startsWith("x-")) throw new Error(`openapi.yaml uses ${key} at ${at}, which sdks/spec.ts does not check`);
  }
  for (const [name, property] of Object.entries(schema.properties ?? {})) checkKeywords(property, `${at}.${name}`);
  for (const [index, part] of [...(schema.allOf ?? []), ...(schema.anyOf ?? [])].entries()) checkKeywords(part, `${at}[${index}]`);
  if (schema.items) checkKeywords(schema.items, `${at}[]`);
  if (typeof schema.additionalProperties === "object") checkKeywords(schema.additionalProperties, `${at}{}`);
}

export const SPEC_PATH = join(import.meta.dir, "..", "openapi.yaml");

export class Spec {
  readonly operations: Operation[];

  constructor(readonly document: Document) {
    this.operations = Object.entries(document.paths).flatMap(([path, item]) => {
      const shared = ((item.parameters ?? []) as Parameter[]).map((parameter) => this.parameter(parameter));
      return METHODS.flatMap((method) => {
        const raw = item[method] as Record<string, unknown> | undefined;
        return raw ? [this.operation(path, method.toUpperCase(), raw, shared)] : [];
      });
    });
    for (const [name, schema] of Object.entries(this.schemas)) checkKeywords(schema, name);
    for (const operation of this.operations) {
      const where = `${operation.method} ${operation.path}`;
      for (const parameter of operation.parameters) checkKeywords(parameter.schema, `${where} ${parameter.name}`);
      if (operation.body) checkKeywords(operation.body, `${where} body`);
      checkKeywords(operation.response, `${where} reply`);
    }
  }

  get version(): string {
    return this.document.info.version;
  }

  get schemas(): Record<string, Schema> {
    return this.document.components.schemas;
  }

  /** The schema a reference names, followed until it is not one. */
  resolve(schema: Schema): Schema {
    let current = schema;
    while (current.$ref) {
      const name = current.$ref.replace("#/components/schemas/", "");
      const found = this.schemas[name];
      if (!found) throw new Error(`openapi.yaml names a missing schema ${current.$ref}`);
      current = found;
    }
    return current;
  }

  /** The schema a field holds besides null, and whether it may be null: type [X, "null"] and anyOf [X, null] alike. */
  nonNull(schema: Schema): { schema: Schema; nullable: boolean } {
    if (schema.anyOf) {
      const branches = schema.anyOf.filter((branch) => this.resolve(branch).type !== "null");
      return { schema: { ...branches[0], description: schema.description ?? branches[0].description }, nullable: branches.length < schema.anyOf.length };
    }
    if (Array.isArray(schema.type)) {
      const types = schema.type.filter((type) => type !== "null");
      return { schema: { ...schema, type: types[0] }, nullable: types.length < schema.type.length };
    }
    return { schema, nullable: false };
  }

  /** A path template with its parameters filled in, each encoded as one segment except a multi-segment one. */
  fill(template: string, values: Record<string, unknown>): string {
    return template.replace(/\{(\w+)\}/g, (_, name: string) => {
      const value = String(values[name]);
      return MULTI_SEGMENT.has(name) ? value.split("/").map(encodeURIComponent).join("/") : encodeURIComponent(value);
    });
  }

  /** An object schema with its allOf parts folded into one set of properties. */
  flatten(schema: Schema): { properties: Record<string, Schema>; required: string[]; open: boolean } {
    const resolved = this.resolve(schema);
    const parts = resolved.allOf ? resolved.allOf.map((part) => this.flatten(part)) : [];
    const own = { properties: resolved.properties ?? {}, required: resolved.required ?? [], open: !resolved.properties && !resolved.allOf };
    return [...parts, own].reduce((merged, part) => ({
      properties: { ...merged.properties, ...part.properties },
      required: [...new Set([...merged.required, ...part.required])],
      open: merged.open && part.open
    }));
  }

  /** The operation a request is for, and its path parameters as the path spells them. */
  match(method: string, pathname: string): { operation: Operation; params: Record<string, string> } | null {
    for (const operation of this.operations) {
      if (operation.method !== method) continue;
      const names: string[] = [];
      const pattern = operation.path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{(\w+)\}/g, (_, name: string) => {
        names.push(name);
        return MULTI_SEGMENT.has(name) ? "(.+)" : "([^/]+)";
      });
      const found = pathname.match(new RegExp(`^${pattern}$`));
      if (found) return { operation, params: Object.fromEntries(names.map((name, index) => [name, decodeURIComponent(found[index + 1])])) };
    }
    return null;
  }

  /** What is wrong with `value` as `schema` describes it: one line per problem, none when it fits. */
  validate(schema: Schema, value: unknown, at = "$"): string[] {
    const resolved = this.resolve(schema);
    if (resolved.anyOf) {
      const branches = resolved.anyOf.map((branch) => this.validate(branch, value, at));
      return branches.some((problems) => problems.length === 0) ? [] : [`${at}: matches none of anyOf (${branches.map((problems) => problems[0]).join("; ")})`];
    }
    if (resolved.allOf || resolved.properties) return this.validateObject(resolved, value, at);
    const problems: string[] = [];
    const types = resolved.type === undefined ? [] : Array.isArray(resolved.type) ? resolved.type : [resolved.type];
    if (types.length > 0 && !types.some((type) => isType(type, value))) return [`${at}: ${JSON.stringify(value)} is not ${types.join(" or ")}`];
    if (resolved.const !== undefined && value !== resolved.const) problems.push(`${at}: must be ${JSON.stringify(resolved.const)}`);
    if (resolved.enum && !resolved.enum.includes(value)) problems.push(`${at}: ${JSON.stringify(value)} is not one of ${resolved.enum.join(", ")}`);
    if (typeof value === "string") {
      if (resolved.pattern && !new RegExp(resolved.pattern, "u").test(value)) problems.push(`${at}: does not match ${resolved.pattern}`);
      if (resolved.minLength !== undefined && value.length < resolved.minLength) problems.push(`${at}: shorter than ${resolved.minLength}`);
      if (resolved.maxLength !== undefined && value.length > resolved.maxLength) problems.push(`${at}: longer than ${resolved.maxLength}`);
    }
    if (typeof value === "number") {
      if (resolved.minimum !== undefined && value < resolved.minimum) problems.push(`${at}: below ${resolved.minimum}`);
      if (resolved.maximum !== undefined && value > resolved.maximum) problems.push(`${at}: above ${resolved.maximum}`);
    }
    if (Array.isArray(value) && resolved.items) value.forEach((item, index) => problems.push(...this.validate(resolved.items as Schema, item, `${at}[${index}]`)));
    return problems;
  }

  private validateObject(schema: Schema, value: unknown, at: string): string[] {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [`${at}: ${JSON.stringify(value)} is not an object`];
    const { properties, required, open } = this.flatten(schema);
    const fields = value as Record<string, unknown>;
    return [
      ...required.filter((name) => !(name in fields)).map((name) => `${at}.${name}: missing`),
      ...Object.entries(fields).flatMap(([name, field]) =>
        properties[name] ? this.validate(properties[name], field, `${at}.${name}`) : open ? [] : [`${at}.${name}: not in openapi.yaml`]
      )
    ];
  }

  private parameter(parameter: Parameter | { $ref: string }): Parameter {
    if ("$ref" in parameter) {
      const found = this.document.components.parameters[parameter.$ref.replace("#/components/parameters/", "")];
      if (!found) throw new Error(`openapi.yaml names a missing parameter ${parameter.$ref}`);
      return found;
    }
    return parameter;
  }

  private operation(path: string, method: string, raw: Record<string, unknown>, shared: Parameter[]): Operation {
    const own = ((raw.parameters ?? []) as Parameter[]).map((parameter) => this.parameter(parameter));
    const body = raw.requestBody as { required?: boolean; content: Record<string, { schema: Schema }> } | undefined;
    const responses = raw.responses as Record<string, { $ref?: string; content?: Record<string, { schema: Schema }> }>;
    const [status, success] = Object.entries(responses).find(([code]) => /^2\d\d$/.test(code)) ?? [];
    if (!status || !success) throw new Error(`${method} ${path} has no success response`);
    const answered = success.$ref ? this.document.components.responses[success.$ref.replace("#/components/responses/", "")] : success;
    return {
      method,
      path,
      operationId: raw.operationId as string,
      tool: (raw["x-tool"] as string | undefined) ?? null,
      resourceType: raw["x-resource-type"] as string | undefined,
      fixedArgs: { ...(raw["x-args"] as Record<string, unknown> | undefined), ...(raw["x-resource-type"] ? { resource_type: raw["x-resource-type"] } : {}) },
      idempotent: raw["x-idempotent"] === true,
      parameters: [...shared, ...own],
      body: body?.content["application/json"]?.schema,
      bodyRequired: body?.required ?? false,
      raw: body?.content["application/octet-stream"] !== undefined,
      status: Number(status),
      response: answered?.content?.["application/json"]?.schema ?? { type: "object" }
    };
  }
}

function isType(type: string, value: unknown): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return typeof value === type;
  }
}

export async function loadSpec(path = SPEC_PATH): Promise<Spec> {
  return new Spec(Bun.YAML.parse(await Bun.file(path).text()) as Document);
}
