import { describe, expect, test } from "bun:test";

import { contentTypeFor } from "./artifacts";
import { fileText, isIndexed, MAX_INDEXED_FILE_BYTES, MAX_TEXT_BYTES, versionText } from "./text_extract";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (path: string, content: string) => fileText(contentTypeFor(path), bytes(content));
const entry = (path: string, size: number) => ({ path, content_type: contentTypeFor(path), bytes: size });

describe("fileText", () => {
  test("keeps what a reader sees of a page: no scripts, styles, comments or tags, entities decoded", () => {
    const page = `<!doctype html><html><head><title>Q3 &amp; Q4</title>
<style>.quarterly { color: red }</style><script type="module">const secret = "quarterly";</script></head>
<body><!-- draft: quarterly --><h1 class="a>b">Plan</h1><p>Caf&eacute; &lt;3 &#8212; &#x1F600; &copy;&nbsp;String</p>
<SCRIPT>alert(1)</SCRIPT><p>A&#0;B &#xD800; &bogus; R&D</p></body></html>`;
    expect(text("index.html", page)).toBe("Q3 & Q4 Plan Café <3 — 😀 © String A\ufffdB \ufffd &bogus; R&D");
  });

  test("reads Markdown as markup, and plain text and CSV as they are", () => {
    expect(text("notes.md", "# Plan\n\nSee <b>this</b> &amp; that")).toBe("# Plan See this & that");
    expect(text("data.csv", "name,note\nAT&amp;T,<b>bold</b>")).toBe("name,note AT&amp;T,<b>bold</b>");
    expect(text("readme.TXT", "  spaced\tout\r\n\u0007text ")).toBe("spaced out text");
  });

  test("drops private-use characters, which icon fonts draw with and search marks matches with", () => {
    expect(text("index.html", "<i>\ue000</i> Menu \uf8ff \ue001")).toBe("Menu");
  });

  test("ends an unclosed script or comment at the end of the file, as a browser does", () => {
    expect(text("index.html", "<p>kept</p><script>never shown")).toBe("kept");
    expect(text("index.html", "<p>kept</p><!-- never shown")).toBe("kept");
  });

  test("reads 1 MB of markup that never closes in one pass", () => {
    for (const unit of ['<a "', "<a href='x' ", "<script ", "<style>", "<!-- ", "<![CDATA[ ", "&#x"]) {
      const started = performance.now();
      text("index.html", unit.repeat(Math.floor(MAX_INDEXED_FILE_BYTES / unit.length)));
      expect({ unit, slow: performance.now() - started > 1000 }).toEqual({ unit, slow: false });
    }
  }, 10_000);
});

describe("isIndexed", () => {
  test("takes pages, Markdown, text and CSV up to 1 MB, by the type each is served as", () => {
    for (const path of ["index.html", "docs/a.htm", "notes.md", "a.txt", "data.CSV"]) expect(isIndexed(entry(path, 10))).toBe(true);
    for (const path of ["app.js", "style.css", "data.json", "logo.svg", "photo.png", "page.html.bak"]) expect(isIndexed(entry(path, 10))).toBe(false);
    expect(isIndexed(entry("index.html", MAX_INDEXED_FILE_BYTES))).toBe(true);
    expect(isIndexed(entry("index.html", MAX_INDEXED_FILE_BYTES + 1))).toBe(false);
  });
});

describe("versionText", () => {
  const read = (files: Record<string, string>) => async (path: string) => (path in files ? bytes(files[path]) : null);
  const entries = (files: Record<string, string>) => Object.entries(files).map(([path, content]) => entry(path, bytes(content).length));

  test("puts index.html first and the rest by path, and skips what search does not read", async () => {
    const files = { "b.md": "beta", "a.txt": "alpha", "index.html": "<p>entry</p>", "app.js": "script", "c.csv": "gamma" };
    expect(await versionText(entries(files), read(files))).toBe("entry alpha beta gamma");
  });

  test("keeps a text once, as a knowledge entry's source and the page showing it give the same words", async () => {
    const files = { "index.html": "<pre>\n# Deploy\n\nRun the tests.</pre>", "entry.md": "# Deploy\n\nRun the tests.\n", "notes.txt": "Run the tests." };
    expect(await versionText(entries(files), read(files))).toBe("# Deploy Run the tests. Run the tests.");
  });

  test("keeps an entry's source once when it holds what reads as a tag, an entity or a comment", async () => {
    const source = "Push <branch> to AT&amp;T <!-- not yet -->";
    const files = { "index.html": `<pre>\n${source.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</pre>`, "entry.md": source };
    expect(await versionText(entries(files), read(files))).toBe(source);
  });

  test("skips a file over 1 MB and one missing from the store", async () => {
    const files = { "index.html": "<p>entry</p>", "big.html": "x".repeat(MAX_INDEXED_FILE_BYTES + 1), "z.txt": "last" };
    const listed = [...entries(files), entry("gone.md", 5)];
    expect(await versionText(listed, read(files))).toBe("entry last");
  });

  test("stops at 200 KB of UTF-8 without splitting a character, and reads nothing after", async () => {
    const files = { "index.html": `<p>${"é".repeat(MAX_TEXT_BYTES)}</p>`, "z.txt": "never read" };
    const asked: string[] = [];
    const kept = await versionText(entries(files), async (path) => {
      asked.push(path);
      return read(files)(path);
    });
    expect(new TextEncoder().encode(kept).length).toBe(MAX_TEXT_BYTES);
    expect(kept).toBe("é".repeat(MAX_TEXT_BYTES / 2));
    expect(asked).toEqual(["index.html"]);
  });
});
