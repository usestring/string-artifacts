import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { layout } from "./html";

const page = layout({ title: "Gallery", caller: null, body: "<main></main>" });
const css = page.match(/<style>([\s\S]*)<\/style>/)?.[1] ?? "";

test("every page loads the theme script before its styles, and its toggle waits hidden for the script", () => {
  expect(page).toMatch(/<script src="\/ui\/theme\.js"><\/script>\n<style>/);
  expect(page).toContain('<button class="quiet sm theme-toggle" type="button" data-theme-toggle hidden>Theme</button>');
  expect(readFileSync(join(import.meta.dirname, "..", "public", "ui", "theme.js"), "utf8")).toContain("string-artifacts.theme");
});

test("dark is the same tokens whether the viewer picked it or the system did, and light picked wins over a dark system", () => {
  const picked = css.match(/:root\[data-theme="dark"\] \{ ([^}]*) \}/)?.[1];
  const system = css.match(/@media \(prefers-color-scheme: dark\) \{ :root:not\(\[data-theme="light"\]\) \{ ([^}]*) \} \}/)?.[1];
  expect(picked).toContain("color-scheme: dark");
  expect(system).toBe(picked);
});

test("every color the dark tokens leave alone is on purpose: white on a solid fill, the code block and the artifact's frame", () => {
  const rules = css.replace(/:root[^{]*\{[^}]*\}/g, "").replace(/@font-face[^}]*\}/g, "");
  const literals = [...rules.matchAll(/[^{};]*\{[^}]*#[\da-f]{3,6}\b[^}]*\}/gi)].map((rule) => rule[0].trim().split("{")[0].trim());
  for (const selector of literals) expect(selector).toMatch(/primary|solid-danger|^pre$|iframe\.frame/);
});
