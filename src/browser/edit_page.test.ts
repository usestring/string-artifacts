import { expect, mock, test } from "bun:test";
import { runInNewContext } from "node:vm";

import { buildBrowserScripts } from "./build";

const DIGEST = "a".repeat(64);
const REMOVE = { type: "string-artifacts.edit.remove", handle: "d1", delete: "row", tag: "tr", digest: DIGEST, preceding: "Qty", following: "Ink", occurrence: 1, count: 1 };

/** A stand-in for an element of the edit bar: what edit.js reads and sets, and its listeners. */
function element(dataset: Record<string, string> = {}) {
  const listeners = new Map<string, (event: unknown) => void>();
  return {
    dataset,
    disabled: true,
    hidden: true,
    title: "",
    textContent: "",
    children: [] as unknown[],
    classList: { toggle: () => {} },
    setAttribute: mock(),
    replaceChildren(...children: unknown[]) {
      this.children = children;
    },
    append(...children: unknown[]) {
      this.children.push(...children);
    },
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    fire: (type: string, event: unknown = { preventDefault: () => {} }) => listeners.get(type)?.(event)
  };
}

/** edit.js on an edit page, with the server answering `responses` in turn. */
async function editPage(...responses: Response[]) {
  const scripts = await buildBrowserScripts();
  const frameWindow = { postMessage: mock() };
  const frame = { contentWindow: frameWindow };
  const controls = new Map<string, ReturnType<typeof element>>();
  for (const selector of ["[data-edit-status]", '[data-edit-step="undo"]', '[data-edit-step="redo"]', "[data-edit-done]", "[data-edit-select]", "[data-edit-part]", "[data-edit-delete]"]) {
    controls.set(selector, element());
  }
  for (const pick of ["column", "row", "wider"]) controls.set(`[data-edit-pick="${pick}"]`, element());
  const bar = { ...element({ endpoint: "/a/art_one/edit", version: "3" }), querySelector: (selector: string) => controls.get(selector) ?? null };
  const receive: ((event: unknown) => void)[] = [];
  const keys: ((event: unknown) => void)[] = [];
  const fetch = mock(async () => responses.shift() ?? Response.json({ error: { message: "no answer" } }, { status: 500 }));
  runInNewContext(scripts.get("public/ui/edit.js") ?? "", {
    document: {
      querySelector: (selector: string) => (selector === "iframe.frame" ? frame : selector === "[data-edit]" ? bar : null),
      addEventListener: (type: string, listener: (event: unknown) => void) => type === "keydown" && keys.push(listener),
      createElement: () => element()
    },
    window: { addEventListener: (type: string, listener: (event: unknown) => void) => type === "message" && receive.push(listener) },
    navigator: { userAgent: "test" },
    location: { pathname: "/a/art_one" },
    fetch
  });
  const fromFrame = (data: Record<string, unknown>, source: unknown = frameWindow) => receive.forEach((listener) => listener({ source, origin: "null", data }));
  const sent = () => frameWindow.postMessage.mock.calls.map(([data]) => data as Record<string, unknown>);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { controls, fetch, fromFrame, sent, settle, keys };
}

test("a delete the frame describes is sent as the signed-in viewer, and the frame takes the part out once it is saved", async () => {
  const page = await editPage(Response.json({ version: 4, message: "Deleted row 2 of a table", line: "v4" }), Response.json({ version: 5, message: "Undo v4", line: "v5" }));
  page.fromFrame({ type: "string-artifacts.edit.ready" });
  page.controls.get("[data-edit-select]")?.fire("click");
  expect(page.sent().at(-1)).toEqual({ type: "string-artifacts.edit.mode", select: true });
  page.fromFrame({ type: "string-artifacts.edit.selected", label: "Row 2", column: true, row: false, wider: true });
  expect([page.controls.get("[data-edit-part]")?.hidden, page.controls.get('[data-edit-pick="column"]')?.hidden, page.controls.get('[data-edit-pick="row"]')?.hidden]).toEqual([false, false, true]);
  page.keys.forEach((listener) => listener({ key: "Delete", preventDefault: () => {} }));
  expect(page.sent().at(-1)).toEqual({ type: "string-artifacts.edit.delete" });

  page.fromFrame(REMOVE);
  await page.settle();
  const [url, init] = page.fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect([url, init.credentials, JSON.parse(String(init.body))]).toEqual([
    "/a/art_one/edit",
    "same-origin",
    { delete: "row", tag: "tr", digest: DIGEST, preceding: "Qty", following: "Ink", occurrence: 1, count: 1, expected_version: 3 }
  ]);
  expect(page.sent().at(-1)).toEqual({ type: "string-artifacts.edit.removed", handle: "d1" });
  expect(page.controls.get("[data-edit-part]")?.hidden).toBe(true);

  page.fromFrame({ type: "string-artifacts.edit.history", step: "undo" });
  await page.settle();
  expect(JSON.parse(String((page.fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({ step: "undo", edit: 4, expected_version: 4 });
  expect(page.sent().filter((data) => data.type === "string-artifacts.edit.apply")).toEqual([{ type: "string-artifacts.edit.apply", handle: "d1", present: true }]);
});

test("a delete from anything but the frame, or one malformed, sends nothing; a refused one is handed back", async () => {
  const page = await editPage(Response.json({ error: { message: "That part isn't in the page's source; a script may write it" } }, { status: 400 }));
  page.controls.get("[data-edit-select]")?.fire("click");
  page.fromFrame(REMOVE, {});
  page.fromFrame({ ...REMOVE, digest: "abc" });
  page.fromFrame({ ...REMOVE, delete: "cell" });
  page.fromFrame({ ...REMOVE, delete: "column" });
  await page.settle();
  expect(page.fetch).not.toHaveBeenCalled();
  // The frame hears back about each one it sent, so none keeps its selection waiting.
  expect(page.sent().filter((data) => data.type === "string-artifacts.edit.refused").length).toBe(3);
  page.fromFrame(REMOVE);
  await page.settle();
  expect(page.sent().at(-1)).toEqual({ type: "string-artifacts.edit.refused", handle: "d1" });
  expect(page.controls.get("[data-edit-status]")?.children).toEqual(["That part isn't in the page's source; a script may write it"]);
});


test("delete messages are ignored before Select is enabled and after it is disabled", async () => {
  const page = await editPage(Response.json({ version: 4 }));
  page.fromFrame(REMOVE);
  await page.settle();
  expect(page.fetch).not.toHaveBeenCalled();
  expect(page.sent().some((data) => data.type === "string-artifacts.edit.removed")).toBe(false);

  page.controls.get("[data-edit-select]")?.fire("click");
  page.fromFrame(REMOVE);
  await page.settle();
  expect(page.fetch).toHaveBeenCalledTimes(1);
  expect(page.sent().at(-1)).toEqual({ type: "string-artifacts.edit.removed", handle: "d1" });

  page.controls.get("[data-edit-select]")?.fire("click");
  page.fromFrame(REMOVE);
  await page.settle();
  expect(page.fetch).toHaveBeenCalledTimes(1);
  expect(page.sent().at(-1)).toEqual({ type: "string-artifacts.edit.mode", select: false });
});
