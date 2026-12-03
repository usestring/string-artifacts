import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { blobKeys, buildEnv } from "../testing/fakes";
import type { Blobs } from "./blobs";
import { FSBlobs } from "./fs";

const bytes = (text: string) => new TextEncoder().encode(text);
const put = (blobs: Blobs, key: string, text = key) => blobs.put(key, bytes(text), "text/plain; charset=utf-8");

describe(`the file store (BLOBS=${process.env.BLOBS || "r2"})`, () => {
  test("gives back what was put, as a stream or all at once, and null for a missing key", async () => {
    const { FILES: blobs } = buildEnv();
    await put(blobs, "artifacts/art_a/up_1/index.html", "<h1>Hello</h1>");

    const whole = await blobs.get("artifacts/art_a/up_1/index.html");
    expect(new TextDecoder().decode(await whole!.arrayBuffer())).toBe("<h1>Hello</h1>");
    const streamed = await blobs.get("artifacts/art_a/up_1/index.html");
    expect(await new Response(streamed!.body).text()).toBe("<h1>Hello</h1>");
    expect(await blobs.get("artifacts/art_a/up_1/missing.html")).toBeNull();
  });

  test("gives back part of a file, for a range", async () => {
    const { FILES: blobs } = buildEnv();
    await put(blobs, "artifacts/art_a/up_1/index.html", "<h1>Hello</h1>");
    const part = await blobs.get("artifacts/art_a/up_1/index.html", { offset: 4, length: 5 });
    expect(new TextDecoder().decode(await part!.arrayBuffer())).toBe("Hello");
    expect(await blobs.get("artifacts/art_a/up_1/missing.html", { offset: 0, length: 5 })).toBeNull();
  });

  test("lists the keys under a prefix in order, a page at a time", async () => {
    const { FILES: blobs } = buildEnv();
    const keys = Array.from({ length: 1001 }, (_, index) => `artifacts/art_a/up_1/f${String(index).padStart(4, "0")}.txt`);
    for (let start = 0; start < keys.length; start += 100) await Promise.all(keys.slice(start, start + 100).map((key) => put(blobs, key)));
    await put(blobs, "artifacts/art_b/up_1/index.html");

    const pages = [await blobs.list("artifacts/art_a/up_1/")];
    expect(pages[0].cursor).not.toBeNull();
    while (pages.at(-1)!.cursor) pages.push(await blobs.list("artifacts/art_a/up_1/", pages.at(-1)!.cursor));
    expect(pages.flatMap((page) => page.keys)).toEqual(keys);
  }, 60_000);

  test("a prefix matches keys as text, so it need not end at a slash", async () => {
    const { FILES: blobs } = buildEnv();
    for (const key of ["artifacts/art_a/up_1/index.html", "artifacts/art_a/up_10/index.html", "artifacts/art_a/up_2/index.html"]) await put(blobs, key);
    expect(await blobs.list("artifacts/art_a/up_1")).toEqual({ keys: ["artifacts/art_a/up_1/index.html", "artifacts/art_a/up_10/index.html"], cursor: null });
    expect(await blobs.list("artifacts/art_c/")).toEqual({ keys: [], cursor: null });
  });

  test("holds a file and a folder of the same name, and lists keys in key order", async () => {
    const { FILES: blobs } = buildEnv();
    for (const key of ["p/docs/index.html", "p/docs", "p/docs.txt", "p/docs0"]) await put(blobs, key);
    expect(await blobs.list("p/")).toEqual({ keys: ["p/docs", "p/docs.txt", "p/docs/index.html", "p/docs0"], cursor: null });
    const docs = await blobs.get("p/docs");
    expect(new TextDecoder().decode(await docs!.arrayBuffer())).toBe("p/docs");
  });

  test("deleting each page as it is listed reaches every key", async () => {
    const { FILES: blobs } = buildEnv();
    const keys = Array.from({ length: 1001 }, (_, index) => `artifacts/art_a/up_1/f${String(index).padStart(4, "0")}.txt`);
    for (let start = 0; start < keys.length; start += 100) await Promise.all(keys.slice(start, start + 100).map((key) => put(blobs, key)));
    let cursor: string | null = null;
    do {
      const page = await blobs.list("artifacts/art_a/", cursor);
      await blobs.delete(page.keys);
      cursor = page.cursor;
    } while (cursor);
    expect(await blobKeys(blobs)).toEqual([]);
  }, 60_000);

  test("deletes keys, and one already gone is no error", async () => {
    const { FILES: blobs } = buildEnv();
    await put(blobs, "artifacts/art_a/up_1/one.txt");
    await put(blobs, "artifacts/art_a/up_1/two.txt");
    await blobs.delete(["artifacts/art_a/up_1/one.txt", "artifacts/art_a/up_1/never.txt"]);
    await blobs.delete([]);
    expect(await blobKeys(blobs)).toEqual(["artifacts/art_a/up_1/two.txt"]);
  });
});

describe("FSBlobs", () => {
  const withDirectory = async (run: (directory: string, blobs: FSBlobs) => Promise<void>) => {
    const directory = mkdtempSync(join(tmpdir(), "artifacts-fs-"));
    try {
      await run(directory, new FSBlobs(directory));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  test("refuses a key that would leave its directory", () =>
    withDirectory(async (_, blobs) => {
      await expect(put(blobs, "../escaped.txt")).rejects.toThrow("outside the storage directory");
      await expect(blobs.get("artifacts/../../etc/passwd")).rejects.toThrow("outside the storage directory");
      await expect(blobs.delete(["/etc/passwd"])).rejects.toThrow("outside the storage directory");
    }));

  test("works with the filesystem root as its directory", async () => {
    const blobs = new FSBlobs("/");
    expect(await blobs.get("tmp/artifacts-no-such-key/index.html")).toBeNull();
    expect(await blobs.list("tmp/artifacts-no-such-key/")).toEqual({ keys: [], cursor: null });
  });

  test("removes the directories a deletion empties, even one only the whole batch empties", () =>
    withDirectory(async (directory, blobs) => {
      await put(blobs, "artifacts/art_a/up_1/index.html");
      await put(blobs, "artifacts/art_a/up_2/index.html");
      await put(blobs, "artifacts/art_b/up_1/index.html");
      await blobs.delete(["artifacts/art_a/up_1/index.html", "artifacts/art_a/up_2/index.html"]);
      expect(existsSync(join(directory, "artifacts", "art_a"))).toBe(false);
      expect(existsSync(join(directory, "artifacts", "art_b"))).toBe(true);
    }));

  test("removes the directories a deletion empties and keeps its own", () =>
    withDirectory(async (directory, blobs) => {
      await put(blobs, "artifacts/art_a/up_1/assets/app.js");
      await put(blobs, "artifacts/art_b/up_1/index.html");
      await blobs.delete(["artifacts/art_a/up_1/assets/app.js"]);
      expect(existsSync(join(directory, "artifacts", "art_a"))).toBe(false);
      expect(existsSync(join(directory, "artifacts", "art_b", "up_1"))).toBe(true);

      await blobs.delete(["artifacts/art_b/up_1/index.html"]);
      expect(existsSync(join(directory, "artifacts"))).toBe(false);
      expect(existsSync(directory)).toBe(true);
    }));
});
