// Stands between an SDK and the preview server: it checks every request and reply against openapi.yaml, so the
// suite proves the spec describes what the server does and what the SDKs send, and it answers with a fault when the
// suite asks for one, so retries can be tested without making the server fail.
import type { Operation, Parameter, Spec } from "../spec";

export type Fault = { status: number; body: unknown; headers?: Record<string, string> };
export type Seen = { method: string; path: string; tool?: string; faulted: boolean };

const HOP_HEADERS = ["content-length", "content-encoding", "transfer-encoding", "connection", "host"];

export class Proxy {
  readonly seen: Seen[] = [];
  readonly problems: string[] = [];
  private faults: Fault[] = [];
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(
    private readonly spec: Spec,
    private readonly upstream: string
  ) {
    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => this.handle(request) });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** The next requests get these answers instead of reaching the server, one each. */
  fail(...faults: Fault[]): void {
    this.faults.push(...faults);
  }

  reset(): void {
    this.seen.length = 0;
    this.problems.length = 0;
    this.faults = [];
  }

  stop(): void {
    this.server.stop(true);
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const raw = request.method === "GET" || request.method === "DELETE" ? new Uint8Array() : new Uint8Array(await request.arrayBuffer());
    const text = new TextDecoder().decode(raw);
    const where = `${request.method} ${url.pathname}${url.search}`;
    const call = url.pathname === "/mcp" ? (parse(text) as { params?: { name?: string } } | undefined) : undefined;
    // Only the API and the MCP endpoint are the spec's; sign-in and OAuth pass through as they are.
    const operation = url.pathname.startsWith("/api/") ? this.checkRequest(request.method, url, text, where) : undefined;
    const seen: Seen = { method: request.method, path: url.pathname + url.search, tool: call?.params?.name ?? operation?.tool ?? undefined, faulted: false };
    this.seen.push(seen);
    const fault = this.faults.shift();
    if (fault) {
      seen.faulted = true;
      return new Response(JSON.stringify(fault.body), { status: fault.status, headers: { "content-type": "application/json", ...fault.headers } });
    }
    const headers = new Headers(request.headers);
    for (const name of HOP_HEADERS) headers.delete(name);
    const response = await fetch(this.upstream + url.pathname + url.search, {
      method: request.method,
      headers,
      body: raw.length ? raw : undefined,
      redirect: "manual"
    });
    const reply = await response.text();
    if (url.pathname === "/mcp") this.checkTool(call?.params?.name, reply, where);
    else if (operation) this.checkReply(operation, response.status, reply, where);
    const out = new Headers(response.headers);
    for (const name of HOP_HEADERS) out.delete(name);
    return new Response(reply, { status: response.status, headers: out });
  }

  private problem(where: string, problems: string[]): void {
    this.problems.push(...problems.map((problem) => `${where}: ${problem}`));
  }

  /** The operation a REST request is for, with what in its query and body the spec does not describe. */
  private checkRequest(method: string, url: URL, text: string, where: string): Operation | undefined {
    const matched = this.spec.match(method, url.pathname);
    if (!matched) {
      this.problem(where, ["no operation in openapi.yaml"]);
      return undefined;
    }
    const { operation } = matched;
    const query = operation.parameters.filter((parameter) => parameter.in === "query");
    for (const [name, value] of url.searchParams) {
      const parameter = query.find((each) => each.name === name);
      if (!parameter) this.problem(where, [`query ${name} is not in openapi.yaml`]);
      else this.problem(where, this.spec.validate(parameter.schema, fromQuery(this.spec, parameter, value), `query.${name}`));
    }
    for (const parameter of query) if (parameter.required && !url.searchParams.has(parameter.name)) this.problem(where, [`query ${parameter.name} is required`]);
    if (operation.body) this.problem(where, this.spec.validate(operation.body, text ? parse(text) : {}, "body"));
    else if (text && !operation.raw) this.problem(where, ["sends a body the operation does not take"]);
    return operation;
  }

  private checkReply(operation: Operation, status: number, text: string, where: string): void {
    const body = parse(text);
    if (status >= 200 && status < 300) {
      if (status !== operation.status) this.problem(where, [`answered ${status}, but openapi.yaml says ${operation.status}`]);
      this.problem(where, this.spec.validate(operation.response, body, "reply"));
    } else {
      this.problem(where, this.spec.validate({ $ref: "#/components/schemas/Error" }, body, `reply ${status}`));
    }
  }

  /** A tool's structured result is the reply of the REST operations that run the tool. */
  private checkTool(tool: string | undefined, text: string, where: string): void {
    const reply = parse(text) as { result?: { structuredContent?: unknown; isError?: boolean } } | undefined;
    const result = reply?.result;
    if (!result) return;
    if (result.isError) {
      this.problem(where, this.spec.validate({ $ref: "#/components/schemas/ToolError" }, result.structuredContent, "structuredContent"));
      return;
    }
    const operation = this.spec.operations.find((each) => each.tool === tool);
    if (operation) this.problem(where, this.spec.validate(operation.response, result.structuredContent, `${tool} structuredContent`));
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A query value as the type its schema gives it. */
function fromQuery(spec: Spec, parameter: Parameter, value: string): unknown {
  const schema = spec.resolve(parameter.schema);
  if (schema.type === "integer" || schema.type === "number") return Number(value);
  if (schema.type === "boolean") return value === "true" ? true : value === "false" ? false : value;
  return value;
}
