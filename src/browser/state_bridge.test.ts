import { expect, mock, test } from "bun:test";
import { runInNewContext } from "node:vm";

import { buildBrowserScripts } from "./build";

const APP = "https://artifacts.test";
const KEY = "view-specific-key";

async function viewer(response: Promise<Response>) {
  const scripts = await buildBrowserScripts();
  let receive: (event: Record<string, unknown>) => void = () => {};
  const frameWindow = { postMessage: mock() };
  const frame = { contentWindow: frameWindow, dataset: { state: "/a/art_one/state", stateKey: KEY } };
  const fetch = mock(() => response);
  runInNewContext(scripts.get("public/ui/viewer.js") ?? "", {
    document: { querySelector: (selector: string) => (selector === "iframe.frame" ? frame : null), querySelectorAll: () => [], getElementById: () => null },
    window: { addEventListener: (_: string, handler: typeof receive) => (receive = handler) },
    fetch
  });
  return { scripts, frameWindow, fetch, receive: (event: Record<string, unknown>) => receive(event) };
}

test("saved-state calls from a navigated frame need the original view's key and a reply port", async () => {
  const bridge = await viewer(Promise.resolve(Response.json({ private: "data" })));
  const port = { postMessage: mock(), close: mock() };
  const call = { type: "string-artifacts.state", call: "one", op: "get", collection: "votes", id: "mine" };
  const event = { source: bridge.frameWindow, origin: "null", ports: [port] };
  bridge.receive({ ...event, data: call });
  bridge.receive({ ...event, data: { ...call, key: "another-view" } });
  bridge.receive({ ...event, source: {}, data: { ...call, key: KEY } });
  bridge.receive({ ...event, origin: APP, data: { ...call, key: KEY } });
  bridge.receive({ ...event, ports: [], data: { ...call, key: KEY } });
  expect(bridge.fetch).not.toHaveBeenCalled();
  expect(port.postMessage).not.toHaveBeenCalled();
  expect(bridge.frameWindow.postMessage).not.toHaveBeenCalled();
});

test("the injected API sends the view key and receives pending data only on the calling document's port", async () => {
  const response = Promise.withResolvers<Response>();
  const bridge = await viewer(response.promise);
  const parent = {
    postMessage: mock((data: Record<string, unknown>, target: string, ports: MessagePort[]) => {
      expect(target).toBe(APP);
      expect(data.key).toBe(KEY);
      bridge.receive({ data, ports, source: bridge.frameWindow, origin: "null" });
    })
  };
  const page: { parent: typeof parent; stringArtifacts?: { state: { get: (collection: string, id: string) => Promise<unknown> } } } = { parent };
  runInNewContext(bridge.scripts.get("public/__state.js") ?? "", {
    document: { currentScript: { dataset: { app: APP, key: KEY } } },
    window: page,
    crypto,
    MessageChannel,
    TextEncoder,
    setTimeout,
    clearTimeout
  });
  if (!page.stringArtifacts) throw new Error("The saved-state API was not installed");
  const result = page.stringArtifacts.state.get("votes", "mine");
  expect(bridge.fetch).toHaveBeenCalledTimes(1);
  bridge.receive({ source: bridge.frameWindow, origin: "null", ports: [], data: { type: "string-artifacts.state", call: "after-navigation", op: "info" } });
  response.resolve(Response.json({ data: "private answer" }));
  expect(await result).toEqual({ data: "private answer" });
  expect(bridge.fetch).toHaveBeenCalledTimes(1);
  expect(bridge.frameWindow.postMessage).not.toHaveBeenCalled();
});
