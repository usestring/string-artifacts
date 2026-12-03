import type { BrowserBinding, WorkersWebSocket } from "./cloudflare.types";
import { getBase64Decoded } from "./crypto_helpers";
import type { Network } from "./network";

/** The size of the page a thumbnail pictures, in CSS pixels. */
export type Viewport = { width: number; height: number };

/** A browser the render job drives: opened once a run, a fresh page for each picture. */
export type Renderer = {
  /** A JPEG of `url` as a viewport of `size` shows it once it has loaded, or once loading took too long. */
  screenshot(url: string, size: Viewport): Promise<Uint8Array<ArrayBuffer>>;
  close(): Promise<void>;
};

/** Opens a Renderer, so a run with nothing to render starts no browser. */
export type OpenRenderer = () => Promise<Renderer>;

/** The part of a WebSocket a CDP connection uses: the Workers runtime's once accepted, Bun's, or a test's. */
export type Socket = Omit<WorkersWebSocket, "accept">;

const COMMAND_MS = 15_000;
/** How long reaching a browser may take, its socket or the address it names. */
export const OPEN_MS = 15_000;
const LOAD_MS = 8_000;
/** What a page gets after its load event to finish drawing: fonts, charts, a first animation frame. */
const SETTLE_MS = 750;
const JPEG_QUALITY = 80;

/** The browser went away, not the page: whatever it was doing says nothing about the page it pictured. */
export class BrowserGone extends Error {}

/** `work`, or the error `what` once `ms` passes first. */
export function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(what)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

type Pending = { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
type Listener = { method: string; sessionId: string | undefined; heard: (params: Record<string, unknown>) => void };

/** The Chrome DevTools Protocol over one socket: commands answered by id, events by method and session. */
export class CDPConnection {
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private listeners: Listener[] = [];
  private closed: Error | null = null;

  constructor(private readonly socket: Socket) {
    socket.addEventListener("message", (event) => this.receive(event.data));
    socket.addEventListener("close", () => this.fail(new BrowserGone("The browser closed the connection")));
    socket.addEventListener("error", () => this.fail(new BrowserGone("The browser connection failed")));
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The browser did not answer ${method} within ${COMMAND_MS / 1000} seconds`));
      }, COMMAND_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /** Calls `heard` with each `method` event of `sessionId` until the returned function is called. */
  listen(method: string, sessionId: string | undefined, heard: (params: Record<string, unknown>) => void): () => void {
    const listener: Listener = { method, sessionId, heard };
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((other) => other !== listener);
    };
  }

  /** Resolves on the next `method` event of `sessionId`, or after `ms` either way. */
  event(method: string, sessionId: string | undefined, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop();
        resolve();
      };
      const timer = setTimeout(done, ms);
      const stop = this.listen(method, sessionId, done);
    });
  }

  close(): void {
    this.fail(new BrowserGone("The browser connection was closed"));
    this.socket.close();
  }

  private receive(data: unknown): void {
    let message: { id?: number; method?: string; sessionId?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } };
    try {
      message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
    } catch {
      return;
    }
    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`The browser refused: ${message.error.message ?? "unknown error"}`));
      else pending.resolve(message.result ?? {});
      return;
    }
    for (const listener of this.listeners) if (listener.method === message.method && listener.sessionId === message.sessionId) listener.heard(message.params ?? {});
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = error;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

/**
 * Pictures `url` in a page of its own, in a browser context of its own, which closes with the picture taken:
 * nothing one render leaves, a cookie or a cache entry, reaches the next. A page that answers with an error status
 * is refused rather than pictured, so no thumbnail shows a "Not found".
 */
async function screenshot(cdp: CDPConnection, url: string, size: Viewport): Promise<Uint8Array<ArrayBuffer>> {
  const context = await cdp.send("Target.createBrowserContext", { disposeOnDetach: true }).catch(() => null);
  const browserContextId = typeof context?.browserContextId === "string" ? context.browserContextId : undefined;
  const { targetId } = (await cdp.send("Target.createTarget", { url: "about:blank", ...(browserContextId ? { browserContextId } : {}) })) as { targetId: string };
  let stopListening = () => {};
  try {
    const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
    const refused: number[] = [];
    stopListening = cdp.listen("Network.responseReceived", sessionId, (params) => {
      const response = params.response as { status?: number } | undefined;
      if (params.type === "Document" && typeof response?.status === "number" && response.status >= 400) refused.push(response.status);
    });
    await Promise.all([
      cdp.send("Network.enable", {}, sessionId),
      cdp.send("Emulation.setDeviceMetricsOverride", { width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false }, sessionId),
      cdp.send("Page.enable", {}, sessionId)
    ]);
    const loaded = cdp.event("Page.loadEventFired", sessionId, LOAD_MS);
    const navigated = await cdp.send("Page.navigate", { url }, sessionId);
    if (typeof navigated.errorText === "string" && navigated.errorText) throw new Error(`The browser could not load the page: ${navigated.errorText}`);
    await loaded;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    if (refused.length > 0) throw new Error(`The page answered ${refused[0]}`);
    const { data } = (await cdp.send(
      "Page.captureScreenshot",
      { format: "jpeg", quality: JPEG_QUALITY, clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 } },
      sessionId
    )) as { data: string };
    const picture = getBase64Decoded(data);
    if (!picture) throw new Error("The browser sent a screenshot that is not base64");
    return picture;
  } finally {
    stopListening();
    // Disposing a context closes its pages; a page opened outside one is closed itself.
    await (browserContextId ? cdp.send("Target.disposeBrowserContext", { browserContextId }) : cdp.send("Target.closeTarget", { targetId })).catch(() => {});
  }
}

/** A Renderer over an open connection; `release` ends what opening it started. */
function rendererOver(cdp: CDPConnection, release: () => Promise<void>): Renderer {
  return {
    screenshot: (url, size) => screenshot(cdp, url, size),
    async close() {
      await release().catch(() => {});
      cdp.close();
    }
  };
}

const BINDING_HOST = "https://fake.host";
/** How long Cloudflare keeps an idle session's browser before closing it, in milliseconds. */
const KEEP_ALIVE_MS = 60_000;

/**
 * Cloudflare Browser Run through its Workers binding, as @cloudflare/puppeteer reaches it: acquire a session,
 * then speak CDP over the WebSocket the binding upgrades to. Closing the browser ends the session.
 */
export function bindingRenderer(binding: BrowserBinding): OpenRenderer {
  return async () => {
    const acquired = await binding.fetch(`${BINDING_HOST}/v1/devtools/browser?keep_alive=${KEEP_ALIVE_MS}`, { method: "POST" });
    if (!acquired.ok) throw new Error(`Browser Run gave no browser: ${acquired.status} ${(await acquired.text()).slice(0, 200)}`);
    const { sessionId } = (await acquired.json()) as { sessionId: string };
    const upgraded = await binding.fetch(`${BINDING_HOST}/v1/devtools/browser/${encodeURIComponent(sessionId)}`, { headers: { upgrade: "websocket" } });
    const socket = upgraded.webSocket;
    if (!socket) throw new Error(`Browser Run did not open session ${sessionId}: ${upgraded.status}`);
    socket.accept();
    const cdp = new CDPConnection(socket);
    return rendererOver(cdp, async () => {
      await cdp.send("Browser.close");
    });
  };
}

function openSocket(url: string): Promise<Socket> {
  const host = new URL(url).host;
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`The browser at ${host} did not answer within ${OPEN_MS / 1000} seconds`));
    }, OPEN_MS);
    socket.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve(socket as unknown as Socket);
      },
      { once: true }
    );
    socket.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        reject(new Error(`Could not connect to the browser at ${host}`));
      },
      { once: true }
    );
  });
}

const ADDRESS = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:.]+\])$/i;

/**
 * A browser this server reaches over CDP, such as headless Chrome started with --remote-debugging-port, or a
 * browser service that serves it: a ws:// or wss:// address is connected to as it is; an http:// or https:// one
 * is asked for its browser's socket at /json/version, under the address's own path and query, and the socket is
 * then reached the same way. The browser may be shared, so closing leaves it running.
 */
export function cdpRenderer(address: string, resolve: Network["resolve"]): OpenRenderer {
  return async () => {
    const configured = new URL(address);
    let socketURL = configured;
    if (configured.protocol === "http:" || configured.protocol === "https:") {
      const base = configured.pathname.replace(/\/$/, "");
      const endpoint = new URL(configured);
      endpoint.pathname = `${base}/json/version`;
      // WHY: Chrome answers /json/version only to a Host that is an address or localhost, so a name on plain http,
      // such as a compose service's, is reached by the address it resolves to; https is a proxy that answers by name.
      if (endpoint.protocol === "http:" && endpoint.hostname !== "localhost" && !ADDRESS.test(endpoint.hostname)) {
        const [found] = await resolve(endpoint.hostname);
        if (!found) throw new Error(`The browser at ${configured.host} does not resolve`);
        endpoint.hostname = found.includes(":") ? `[${found}]` : found;
      }
      const version = await fetch(endpoint, { signal: AbortSignal.timeout(OPEN_MS) });
      if (!version.ok) throw new Error(`The browser at ${configured.host} answered /json/version with ${version.status}`);
      const { webSocketDebuggerUrl } = (await version.json()) as { webSocketDebuggerUrl?: string };
      if (!webSocketDebuggerUrl) throw new Error(`The browser at ${configured.host} named no webSocketDebuggerUrl`);
      socketURL = new URL(endpoint);
      socketURL.protocol = configured.protocol === "https:" ? "wss:" : "ws:";
      socketURL.pathname = `${base}${new URL(webSocketDebuggerUrl).pathname}`;
    }
    return rendererOver(new CDPConnection(await openSocket(socketURL.toString())), async () => {});
  };
}
