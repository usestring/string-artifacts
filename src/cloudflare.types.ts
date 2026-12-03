// The slice of the Workers runtime this Worker uses, declared here so the
// package typechecks without @cloudflare/workers-types. Wrangler bundles
// without consulting it; widening it means the code started using something new.

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: { changes: number };
}

export interface D1PreparedStatement {
  bind(...values: (string | number | null)[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
  /** A session whose queries see the database at least as it was when it began (the Sessions API). */
  withSession?(constraint: "first-primary" | "first-unconstrained"): D1DatabaseSession;
}

export interface D1DatabaseSession {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

/** The Cache API's cache (`caches.default`): this data center's copy of responses the Worker put there. */
export interface Cache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface R2Object {
  key: string;
  size: number;
  httpMetadata?: { contentType?: string };
}

export interface R2ObjectBody extends R2Object {
  body: ReadableStream;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2Bucket {
  put(key: string, value: Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<R2Object>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectBody | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{
    objects: R2Object[];
    truncated: boolean;
    cursor?: string;
  }>;
}

/** A Rate Limiting binding (`ratelimits` in wrangler.jsonc). Its limit and period are set there, not per call. */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** The server end of a WebSocket the Workers runtime upgraded a fetch to, which takes messages once accepted. */
export interface WorkersWebSocket {
  accept(): void;
  send(data: string): void;
  close(): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void;
}

/** A Browser Run binding (`browser` in wrangler.jsonc): a fetcher whose upgrade answers carry the socket. */
export interface BrowserBinding {
  fetch(input: string, init?: RequestInit): Promise<Response & { webSocket?: WorkersWebSocket | null }>;
}

export interface ScheduledController {
  /** When the Cron Trigger was due, in epoch milliseconds. */
  scheduledTime: number;
}
