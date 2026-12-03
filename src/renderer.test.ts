import { afterEach, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";

import { publishArtifact } from "./artifacts";
import { buildCaller } from "./auth";
import type { BrowserBinding, WorkersWebSocket } from "./cloudflare.types";
import { assertConfig, TEAM } from "./config";
import { recordSignIn } from "./identity";
import { bindingRenderer, cdpRenderer, CDPConnection } from "./renderer";
import { buildEnv, FakeContext } from "./testing/fakes";
import { renderThumbnails, thumbnailOf } from "./thumbnails";
import worker from "./worker";

type Sent = { id: number; method: string; params: Record<string, unknown>; sessionId?: string };

/**
 * A browser at the far end of a CDP socket, answering what screenshot() asks the way Chrome does: a context, a page
 * and its session, then the page's document response and load event once it navigates.
 */
class ScriptedBrowser implements WorkersWebSocket {
  readonly sent: Sent[] = [];
  private readonly listeners: Record<string, ((event: { data?: unknown }) => void)[]> = {};
  documentStatus = 200;
  /** Whether it makes browser contexts, which a shared browser may refuse. */
  contexts = true;
  accepted = false;
  closed = false;

  accept(): void {
    this.accepted = true;
  }

  send(data: string): void {
    const message = JSON.parse(data) as Sent;
    this.sent.push(message);
    queueMicrotask(() => this.answer(message));
  }

  close(): void {
    this.closed = true;
    this.emit("close", {});
  }

  addEventListener(type: "message" | "close" | "error", listener: (event: { data?: unknown }) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  methods(): string[] {
    return this.sent.map((message) => message.method);
  }

  private emit(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }

  private reply(id: number, result: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify({ id, result }) });
  }

  private refuse(id: number, message: string): void {
    this.emit("message", { data: JSON.stringify({ id, error: { message } }) });
  }

  private event(method: string, sessionId: string, params: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify({ method, sessionId, params }) });
  }

  private answer(message: Sent): void {
    switch (message.method) {
      case "Target.createBrowserContext":
        return this.contexts ? this.reply(message.id, { browserContextId: "ctx_1" }) : this.refuse(message.id, "Not allowed");
      case "Target.createTarget":
        return this.reply(message.id, { targetId: "tgt_1" });
      case "Target.attachToTarget":
        return this.reply(message.id, { sessionId: "ses_1" });
      case "Page.navigate":
        this.reply(message.id, { frameId: "frm_1" });
        this.event("Network.responseReceived", "ses_1", { type: "Document", response: { status: this.documentStatus } });
        return this.event("Page.loadEventFired", "ses_1", {});
      case "Page.captureScreenshot":
        return this.reply(message.id, { data: btoa("JPEG bytes") });
      default:
        return this.reply(message.id, {});
    }
  }
}

const SIZE = { width: 1200, height: 630 };
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("the CDP connection", () => {
  test("pictures a page in a context of its own, sized as asked, and closes both after", async () => {
    const browser = new ScriptedBrowser();
    const renderer = await bindingRendererOver(browser);
    expect(text(await renderer.screenshot("https://content.test/shot/token", SIZE))).toBe("JPEG bytes");
    expect(browser.methods()).toEqual([
      "Target.createBrowserContext",
      "Target.createTarget",
      "Target.attachToTarget",
      "Network.enable",
      "Emulation.setDeviceMetricsOverride",
      "Page.enable",
      "Page.navigate",
      "Page.captureScreenshot",
      "Target.disposeBrowserContext"
    ]);
    const byMethod = new Map(browser.sent.map((message) => [message.method, message]));
    expect(byMethod.get("Target.createTarget")?.params).toEqual({ url: "about:blank", browserContextId: "ctx_1" });
    expect(byMethod.get("Target.attachToTarget")?.params).toEqual({ targetId: "tgt_1", flatten: true });
    expect(byMethod.get("Emulation.setDeviceMetricsOverride")).toMatchObject({ sessionId: "ses_1", params: { width: 1200, height: 630, deviceScaleFactor: 1, mobile: false } });
    expect(byMethod.get("Page.navigate")).toMatchObject({ sessionId: "ses_1", params: { url: "https://content.test/shot/token" } });
    expect(byMethod.get("Page.captureScreenshot")?.params).toEqual({ format: "jpeg", quality: 80, clip: { x: 0, y: 0, width: 1200, height: 630, scale: 1 } });
    await renderer.close();
    expect(browser.methods().at(-1)).toBe("Browser.close");
    expect(browser.closed).toBe(true);
  });

  test("refuses to picture a page that answered with an error, and still closes its page", async () => {
    const browser = new ScriptedBrowser();
    browser.documentStatus = 410;
    const renderer = await bindingRendererOver(browser);
    await expect(renderer.screenshot("https://content.test/shot/token", SIZE)).rejects.toThrow("The page answered 410");
    expect(browser.methods().at(-1)).toBe("Target.disposeBrowserContext");
  });

  test("without a context of its own, pictures in the default one and closes the page it opened", async () => {
    const browser = new ScriptedBrowser();
    browser.contexts = false;
    const renderer = await bindingRendererOver(browser);
    expect(text(await renderer.screenshot("https://content.test/shot/token", SIZE))).toBe("JPEG bytes");
    expect(browser.sent.find((message) => message.method === "Target.createTarget")?.params).toEqual({ url: "about:blank" });
    expect(browser.methods().at(-1)).toBe("Target.closeTarget");
    expect(browser.methods()).not.toContain("Target.disposeBrowserContext");
  });

  test("rejects what is waiting when the browser goes away", async () => {
    const silent: WorkersWebSocket & { listeners: ((event: { data?: unknown }) => void)[] } = {
      listeners: [],
      accept() {},
      send() {},
      close() {},
      addEventListener(type, listener) {
        if (type === "close") this.listeners.push(listener);
      }
    };
    const cdp = new CDPConnection(silent);
    const waiting = cdp.send("Browser.getVersion");
    for (const listener of silent.listeners) listener({});
    await expect(waiting).rejects.toThrow("The browser closed the connection");
    await expect(cdp.send("Browser.getVersion")).rejects.toThrow("The browser closed the connection");
  });
});

/** A Browser Run binding over a scripted browser, recording what it was asked. */
function scriptedBinding(browser: ScriptedBrowser, acquired: Response = Response.json({ sessionId: "sess_42" })) {
  const requests: { url: string; init?: RequestInit }[] = [];
  const binding: BrowserBinding = {
    async fetch(input, init) {
      requests.push({ url: input, init });
      if (init?.method === "POST") return acquired;
      return Object.assign(new Response(null), { webSocket: browser });
    }
  };
  return { binding, requests };
}

async function bindingRendererOver(browser: ScriptedBrowser) {
  return bindingRenderer(scriptedBinding(browser).binding)();
}

describe("the Browser Run binding", () => {
  test("acquires a session, then speaks CDP over the socket the binding upgrades to", async () => {
    const browser = new ScriptedBrowser();
    const { binding, requests } = scriptedBinding(browser);
    const renderer = await bindingRenderer(binding)();
    expect(requests[0]).toMatchObject({ url: "https://fake.host/v1/devtools/browser?keep_alive=60000", init: { method: "POST" } });
    expect(requests[1].url).toBe("https://fake.host/v1/devtools/browser/sess_42");
    expect(new Headers(requests[1].init?.headers).get("upgrade")).toBe("websocket");
    expect(browser.accepted).toBe(true);
    await renderer.close();
  });

  test("says why when Browser Run gives no browser", async () => {
    const { binding } = scriptedBinding(new ScriptedBrowser(), new Response("Too many browsers", { status: 429 }));
    await expect(bindingRenderer(binding)()).rejects.toThrow("Browser Run gave no browser: 429 Too many browsers");
  });
});

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/**
 * A stand-in for Chrome's DevTools endpoint under `base`, which refuses a Host that is not an address or localhost as
 * Chrome does, and names its socket by an address the server may not reach. It records the paths it was asked for.
 */
function devtools(base = "", query = "") {
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url);
      asked.push(`${url.pathname}${url.search}`);
      const host = (request.headers.get("host") ?? "").replace(/:\d+$/, "");
      if (host !== "localhost" && !/^\d+(\.\d+){3}$/.test(host)) return new Response("Host header is specified and is not an IP address or localhost.", { status: 500 });
      if (url.search !== query) return new Response("no token", { status: 401 });
      if (url.pathname === `${base}/json/version`) return Response.json({ webSocketDebuggerUrl: "ws://0.0.0.0:9222/devtools/browser/b-1" });
      return url.pathname === `${base}/devtools/browser/b-1` && server.upgrade(request) ? undefined : new Response("no", { status: 404 });
    },
    websocket: {
      message(socket, data) {
        const { id, method } = JSON.parse(String(data)) as Sent;
        const results: Record<string, Record<string, unknown>> = {
          "Target.createBrowserContext": { browserContextId: "c" },
          "Target.createTarget": { targetId: "t" },
          "Target.attachToTarget": { sessionId: "s" },
          "Page.captureScreenshot": { data: btoa("over CDP") }
        };
        socket.send(JSON.stringify({ id, result: results[method] ?? {} }));
        if (method === "Page.navigate") socket.send(JSON.stringify({ method: "Page.loadEventFired", sessionId: "s", params: {} }));
      }
    }
  });
  servers.push(server);
  return { port: server.port, asked };
}

const NO_NAMES = async () => [];

describe("a browser reached over CDP", () => {
  test("asks an http address for its browser's socket, and reaches that through the address configured", async () => {
    const browser = devtools();
    const renderer = await cdpRenderer(`http://127.0.0.1:${browser.port}`, NO_NAMES)();
    expect(text(await renderer.screenshot("https://content.test/shot/t", SIZE))).toBe("over CDP");
    await renderer.close();
    expect(browser.asked).toEqual(["/json/version", "/devtools/browser/b-1"]);
  });

  test("reaches a name on plain http by the address it resolves to, as Chrome answers no other Host", async () => {
    const browser = devtools();
    const resolved: string[] = [];
    const renderer = await cdpRenderer(`http://chrome:${browser.port}`, async (host) => (resolved.push(host), ["127.0.0.1"]))();
    expect(text(await renderer.screenshot("https://content.test/shot/t", SIZE))).toBe("over CDP");
    await renderer.close();
    expect(resolved).toEqual(["chrome"]);
    await expect(cdpRenderer(`http://chrome:${browser.port}`, NO_NAMES)()).rejects.toThrow(`The browser at chrome:${browser.port} does not resolve`);
  });

  test("keeps the address's own path and query, such as a service's token, for both requests", async () => {
    const browser = devtools("/cdp", "?token=abc");
    const renderer = await cdpRenderer(`http://127.0.0.1:${browser.port}/cdp/?token=abc`, NO_NAMES)();
    expect(text(await renderer.screenshot("https://content.test/shot/t", SIZE))).toBe("over CDP");
    await renderer.close();
    expect(browser.asked).toEqual(["/cdp/json/version?token=abc", "/cdp/devtools/browser/b-1?token=abc"]);
  });

  test("names the host it could not reach", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("down", { status: 503 }) });
    servers.push(server);
    await expect(cdpRenderer(`http://127.0.0.1:${server.port}`, NO_NAMES)()).rejects.toThrow(`The browser at 127.0.0.1:${server.port} answered /json/version with 503`);
  });
});

const CHROME = process.env.CHROME_BIN;

/**
 * The port Chrome listens on for DevTools, which it writes to DevToolsActivePort in its profile once it is open. A
 * Chrome that never opens one is killed, and the error carries what it wrote to stderr.
 */
async function devToolsPort(chrome: Subprocess<"ignore", "ignore", "pipe">, profile: string, waitMS = 30_000): Promise<number> {
  const stderr = new Response(chrome.stderr).text();
  const said = async () => (await stderr).trim().split("\n").slice(-20).join("\n");
  const file = Bun.file(`${profile}/DevToolsActivePort`);
  for (const deadline = Date.now() + waitMS; Date.now() < deadline; ) {
    const [port, path] = (await file.text().catch(() => "")).split("\n");
    if (Number(port) > 0 && path?.startsWith("/devtools/browser/")) return Number(port);
    const code = await Promise.race([chrome.exited, Bun.sleep(100).then(() => null)]);
    if (code !== null) throw new Error(`Chrome exited with code ${code} before it opened a DevTools port:\n${await said()}`);
  }
  chrome.kill();
  throw new Error(`Chrome opened no DevTools port within ${waitMS / 1000} s:\n${await said()}`);
}

/**
 * Opt in with CHROME_BIN, a Chrome or chrome-headless-shell binary: renders a page that tries every way out of the
 * frame in a real browser, through the Worker served on a port, and checks that none reached a server it names.
 */
describe.if(Boolean(CHROME))("a real browser", () => {
  test("pictures a version through the content host, and the page reaches nothing outside it", async () => {
    const hits: string[] = [];
    const outside = Bun.serve({
      port: 0,
      fetch(request) {
        hits.push(new URL(request.url).pathname);
        return new Response("<body style='background:red'>OUTSIDE</body>", { headers: { "content-type": "text/html" } });
      }
    });
    servers.push(outside);
    const away = `http://127.0.0.1:${outside.port}`;
    const ctx = new FakeContext();
    let env = buildEnv();
    const app = Bun.serve({ port: 0, fetch: (request) => worker.fetch(request, env, ctx) });
    servers.push(app);
    const profile = `/tmp/artifacts-renderer-${crypto.randomUUID()}`;
    // WHY: Puppeteer's startup flags, so a fresh profile skips its first-run, default-browser and component-update
    // work and background fetches, none of which the test checks.
    const flags = ["--no-first-run", "--no-default-browser-check", "--disable-component-update", "--disable-background-networking"];
    const chrome = Bun.spawn([CHROME!, "--headless", "--no-sandbox", "--disable-gpu", ...flags, "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe"
    });
    try {
      const debugPort = await devToolsPort(chrome, profile);
      env = buildEnv({ APP_ORIGIN: `http://localhost:${app.port}`, CONTENT_ORIGIN: `http://127.0.0.1:${app.port}`, BROWSER_URL: `http://127.0.0.1:${debugPort}` });
      const config = assertConfig(env);
      const owner = await recordSignIn(env.STORE, "rowan@string.example", "Rowan", TEAM.id, new Date().toISOString());
      const html = `<!doctype html><body style="margin:0;background:#0647d4;color:#fff;font:64px sans-serif"><h1>Rendered</h1><script>
        setTimeout(() => {
          try { window.open("${away}/popup"); } catch {}
          try { top.location.href = "${away}/top"; } catch {}
          fetch("${away}/fetch").catch(() => {});
          new Image().src = "${away}/image";
          location.href = "${away}/navigate";
        }, 50);
      </script></body>`;
      const published = await publishArtifact(config, buildCaller(config, owner, owner, "write", "rest", TEAM.id), { title: "Escape", visibility: "private", files: [{ path: "index.html", content: html }] });
      const result = await renderThumbnails(config, new Date(), Date.now() + 60_000);
      expect(result).toMatchObject({ due: 1, rendered: 1, failed: 0 });
      const picture = await thumbnailOf(config, published.id, 1);
      const object = picture && (await config.blobs.get(picture.blob_key));
      const bytes = new Uint8Array(await object!.arrayBuffer());
      expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
      // An http image is outside the content CSP's img-src too, so nothing at all reaches the other server.
      expect(hits).toEqual([]);
    } finally {
      chrome.kill();
    }
  }, 60_000);
});
