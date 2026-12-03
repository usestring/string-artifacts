// The MCP Apps viewer's one script, which mcp_app.ts inlines into ui://string-artifacts/viewer once built. It speaks
// JSON-RPC with the host over postMessage (ext-apps 2026-01-26) and frames the page a tool result's view link names.
import { ancestorsAllowed, framesBlocked, isObject, readResult, srcdocPage, type Shown } from "./mcp_viewer_result";

const PROTOCOL_VERSION = "2026-01-26";
/** Never allow-same-origin, so the page keeps an opaque origin in a srcdoc frame too. */
const SANDBOX = "allow-scripts allow-forms allow-popups";
const METHOD_NOT_FOUND = -32601;

type Message = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: unknown; result?: unknown };

function start(): void {
  const body = document.body;
  const { appOrigin, contentOrigin, frameAncestors = "" } = body.dataset;
  const title = document.querySelector<HTMLElement>(".title");
  const version = document.querySelector<HTMLElement>(".version");
  const open = document.querySelector<HTMLAnchorElement>(".open");
  const status = document.querySelector<HTMLElement>(".status");
  if (!appOrigin || !contentOrigin || !title || !version || !open || !status) return;
  const origins = { app: appOrigin, content: contentOrigin };
  // The page's frame sits under the viewer and every frame above it, and the content host's frame-ancestors must name each.
  const ancestors = location.ancestorOrigins ? [location.origin, ...Array.from(location.ancestorOrigins)] : null;
  const framing = ancestorsAllowed(ancestors, frameAncestors.split(" ").filter(Boolean));

  // WHY: the host's origin is its own business; nothing sent here is secret, and only the parent's messages are read.
  const post = (message: Record<string, unknown>) => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*");
  let nextID = 1;
  const waiting = new Map<number, (answer: Message) => void>();
  const request = (method: string, params: Record<string, unknown>) =>
    new Promise<Message>((resolve) => {
      const id = nextID++;
      waiting.set(id, resolve);
      post({ id, method, params });
    });

  let host: Record<string, unknown> | null = null;
  let shown: Shown | null | undefined;
  let frame: HTMLIFrameElement | null = null;
  let renders = 0;

  const say = (text: string) => {
    frame?.remove();
    frame = null;
    status.textContent = text;
    status.hidden = false;
  };

  const applyContext = (context: unknown) => {
    if (!isObject(context)) return;
    const root = document.documentElement;
    if (context.theme === "light" || context.theme === "dark") root.style.colorScheme = context.theme;
    const variables = isObject(context.styles) && isObject(context.styles.variables) ? context.styles.variables : {};
    for (const [name, value] of Object.entries(variables)) if (name.startsWith("--") && typeof value === "string") root.style.setProperty(name, value);
    const size = context.containerDimensions;
    if (!isObject(size)) return;
    body.classList.toggle("fill", typeof size.height === "number");
    body.style.maxHeight = typeof size.maxHeight === "number" ? `${size.maxHeight}px` : "";
  };

  /** The view link, or a new one where it has expired, as in a conversation opened again later; null when there is none. */
  const viewURLOf = async (page: Shown): Promise<string | null> => {
    if (page.expiresAt === null || page.expiresAt > Date.now()) return page.viewURL;
    if (!isObject(host?.hostCapabilities) || !host.hostCapabilities.serverTools) return null;
    const answer = await request("tools/call", { name: "read_artifact", arguments: { artifact_id: page.id, version: page.version } });
    return readResult(answer.result, origins)?.viewURL ?? null;
  };

  const render = async () => {
    if (!host || shown === undefined) return;
    const turn = ++renders;
    if (!shown) return say("No page to show.");
    title.textContent = shown.title;
    version.textContent = `v${shown.version}`;
    open.hidden = !shown.url;
    if (shown.url) open.href = shown.url;
    if (!shown.viewURL) return say("No inline view for this call.");
    const viewURL = await viewURLOf(shown);
    // A later result may have come in meanwhile; the later one wins.
    if (turn !== renders) return;
    if (!viewURL) return say("This view has expired.");
    const next = document.createElement("iframe");
    next.setAttribute("sandbox", SANDBOX);
    next.title = shown.title;
    next.referrerPolicy = "no-referrer";
    if (framing && !framesBlocked(host.hostCapabilities, contentOrigin, "openai" in window)) {
      next.src = viewURL;
    } else {
      try {
        const response = await fetch(viewURL, { credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        next.srcdoc = srcdocPage(await response.text(), new URL(".", viewURL).href);
      } catch {
        if (turn === renders) say("Could not load the page.");
        return;
      }
      if (turn !== renders) return;
    }
    frame?.remove();
    frame = next;
    status.hidden = true;
    body.append(next);
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || !isObject(event.data) || event.data.jsonrpc !== "2.0") return;
    const message = event.data as Message;
    if (message.method === undefined) {
      const resolve = typeof message.id === "number" ? waiting.get(message.id) : undefined;
      if (resolve && typeof message.id === "number") {
        waiting.delete(message.id);
        resolve(message);
      }
      return;
    }
    if (message.id !== undefined && message.id !== null) {
      // ui/resource-teardown waits for this answer before the host removes the view; nothing here needs saving.
      const known = message.method === "ping" || message.method === "ui/resource-teardown";
      post(known ? { id: message.id, result: {} } : { id: message.id, error: { code: METHOD_NOT_FOUND, message: `Method not found: ${message.method}` } });
      return;
    }
    if (message.method === "ui/notifications/tool-result") {
      shown = readResult(message.params, origins);
      void render();
    }
    if (message.method === "ui/notifications/tool-cancelled" && shown === undefined) say("Cancelled.");
    if (message.method === "ui/notifications/host-context-changed") applyContext(message.params);
  });

  open.addEventListener("click", (event) => {
    if (!isObject(host?.hostCapabilities) || !host.hostCapabilities.openLinks) return;
    event.preventDefault();
    void request("ui/open-link", { url: open.href });
  });

  let reported = 0;
  const reportSize = () => {
    const height = Math.ceil(document.documentElement.getBoundingClientRect().height);
    if (body.classList.contains("fill") || height === reported) return;
    reported = height;
    post({ method: "ui/notifications/size-changed", params: { height } });
  };

  const appInfo = { name: "String Artifacts", version: "1.0.0" };
  void request("ui/initialize", { appInfo, appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] }, protocolVersion: PROTOCOL_VERSION }).then((answer) => {
    if (!isObject(answer.result)) return say("Could not connect to this host.");
    host = answer.result;
    applyContext(host.hostContext);
    post({ method: "ui/notifications/initialized", params: {} });
    new ResizeObserver(reportSize).observe(document.documentElement);
    void render();
  });
}

start();
