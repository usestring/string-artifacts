import { expect, mock, test } from "bun:test";
import { runInNewContext } from "node:vm";

import { buildBrowserScripts } from "./build";

const SOURCE = "https://artifacts.test/a/art_one/source?v=2";

type Item = { items: Record<string, Promise<Blob>> };

/** viewer.js on a page whose only script work is Copy contents, with the clipboard `clipboard` and `fetch` answering `response`. */
async function copyPage(response: () => Promise<Response>, clipboard: { write?: (items: Item[]) => Promise<void>; writeText: (text: string) => Promise<void> }, withItems = true) {
  const scripts = await buildBrowserScripts();
  let click: (event: Record<string, unknown>) => void = () => {};
  const timers: (() => void)[] = [];
  const link = {
    href: SOURCE,
    dataset: { tip: "Copy contents" } as Record<string, string>,
    attributes: new Set<string>(),
    setAttribute(name: string) {
      this.attributes.add(name);
    },
    removeAttribute(name: string) {
      this.attributes.delete(name);
    },
    addEventListener: (_: string, handler: typeof click) => (click = handler)
  };
  const status = { className: "", textContent: "", setAttribute: mock() };
  const fetch = mock(response);
  runInNewContext(scripts.get("public/ui/viewer.js") ?? "", {
    document: { querySelector: (selector: string) => (selector === "a[data-copy-source]" ? link : null), querySelectorAll: () => [], createElement: () => status, body: { append: mock() } },
    window: { addEventListener: mock() },
    navigator: { clipboard },
    ...(withItems ? { ClipboardItem: class { constructor(readonly items: Record<string, Promise<Blob>>) {} } } : {}),
    Blob,
    fetch,
    setTimeout: (run: () => void) => timers.push(run),
    clearTimeout: () => {}
  });
  const press = async (keys: Record<string, boolean> = {}) => {
    const event = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...keys, preventDefault: mock() };
    click(event);
    for (let tick = 0; tick < 20 && link.dataset.tip === "Copy contents"; tick++) await Bun.sleep(1);
    return event;
  };
  return { link, status, fetch, timers, press };
}

test("a click copies the source through a ClipboardItem, says Copied for a moment, and leaves a modified click to open the link", async () => {
  let copied = "";
  const write = mock(async ([item]: Item[]) => {
    copied = await (await item.items["text/plain"]).text();
  });
  const writeText = mock(async () => {});
  const page = await copyPage(async () => new Response("<h1>Plan</h1>"), { write, writeText });

  const event = await page.press();
  expect(event.preventDefault).toHaveBeenCalledTimes(1);
  expect(page.fetch).toHaveBeenCalledWith(SOURCE, { credentials: "same-origin", redirect: "error" });
  expect([copied, writeText.mock.calls.length]).toEqual(["<h1>Plan</h1>", 0]);
  expect([page.link.dataset.tip, [...page.link.attributes], page.status.textContent]).toEqual(["Copied", ["data-tip-on"], "Copied"]);
  page.timers.at(-1)?.();
  expect([page.link.dataset.tip, [...page.link.attributes], page.status.textContent]).toEqual(["Copy contents", [], ""]);

  const opened = await page.press({ metaKey: true });
  expect([opened.preventDefault.mock.calls.length, page.fetch.mock.calls.length]).toEqual([0, 1]);
});

test("without ClipboardItem it writes the text, and a refused fetch says Couldn't copy and copies nothing", async () => {
  const writeText = mock(async (_: string) => {});
  const copying = await copyPage(async () => new Response("a,b\n1,2\n"), { writeText }, false);
  await copying.press();
  expect([writeText.mock.calls, copying.link.dataset.tip]).toEqual([[["a,b\n1,2\n"]], "Copied"]);

  const write = mock(async ([item]: Item[]) => {
    await item.items["text/plain"];
  });
  const failing = await copyPage(async () => new Response("Not found", { status: 404 }), { write, writeText });
  await failing.press();
  expect([writeText.mock.calls.length, failing.link.dataset.tip, failing.status.textContent]).toEqual([1, "Couldn't copy", "Couldn't copy"]);
});
