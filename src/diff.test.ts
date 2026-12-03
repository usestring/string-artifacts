import { describe, expect, test } from "bun:test";

import { changedSpan, diffText, lineCounts, pairedSpans, unifiedDiff, type Hunk } from "./diff";

const lines = (text: string) => (text === "" ? [] : text.split(/(?<=\n)/));

/** Applies the hunks to a the way patch does, checking every line they claim a holds. */
function apply(a: string, hunks: Hunk[]): string {
  const old = lines(a);
  const out: string[] = [];
  let next = 0;
  for (const hunk of hunks) {
    const start = hunk.fromCount === 0 ? hunk.fromStart : hunk.fromStart - 1;
    expect(start).toBeGreaterThanOrEqual(next);
    while (next < start) out.push(old[next++]);
    expect(out.length).toBe(hunk.toCount === 0 ? hunk.toStart : hunk.toStart - 1);
    for (const line of hunk.lines) {
      if (line.kind !== "added") expect(old[next++]).toBe(line.text);
      if (line.kind !== "removed") out.push(line.text);
    }
  }
  while (next < old.length) out.push(old[next++]);
  return out.join("");
}

function lcsLength(a: string[], b: string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (const line of a) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = line === b[j - 1] ? diagonal + 1 : Math.max(row[j], row[j - 1]);
      diagonal = above;
    }
  }
  return row[b.length];
}

const changedLines = (hunks: Hunk[]) => hunks.flatMap((hunk) => hunk.lines).filter((line) => line.kind !== "same").length;

/** A deterministic generator, so a failure reproduces. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

describe("diffText", () => {
  test("finds nothing between equal texts", () => {
    expect(diffText("", "")).toEqual([]);
    expect(diffText("a\nb\n", "a\nb\n")).toEqual([]);
  });

  test("writes a unified diff with three lines of context and merged nearby changes", () => {
    const a = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n";
    const b = a.replace("2\n", "two\n").replace("8\n", "").replace("17\n", "17\nseventeen and a half\n");
    expect(unifiedDiff("v1/index.html", "v2/index.html", diffText(a, b))).toBe(
      [
        "--- v1/index.html",
        "+++ v2/index.html",
        "@@ -1,11 +1,10 @@",
        " 1",
        "-2",
        "+two",
        " 3",
        " 4",
        " 5",
        " 6",
        " 7",
        "-8",
        " 9",
        " 10",
        " 11",
        "@@ -15,6 +14,7 @@",
        " 15",
        " 16",
        " 17",
        "+seventeen and a half",
        " 18",
        " 19",
        " 20",
        ""
      ].join("\n")
    );
  });

  test("marks a missing final newline, and an added or emptied file starts at line 0", () => {
    expect(unifiedDiff("a", "b", diffText("x\ny", "x\ny\n"))).toBe("--- a\n+++ b\n@@ -1,2 +1,2 @@\n x\n-y\n\\ No newline at end of file\n+y\n");
    expect(unifiedDiff("/dev/null", "b", diffText("", "one\ntwo\n"))).toBe("--- /dev/null\n+++ b\n@@ -0,0 +1,2 @@\n+one\n+two\n");
    expect(unifiedDiff("a", "/dev/null", diffText("one\n", ""))).toBe("--- a\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-one\n");
  });

  test("keeps carriage returns, so a line-ending change is a change", () => {
    const hunks = diffText("a\r\nb\r\n", "a\nb\r\n");
    expect(hunks[0].lines.map((line) => [line.kind, line.text])).toEqual([
      ["removed", "a\r\n"],
      ["added", "a\n"],
      ["same", "b\r\n"]
    ]);
  });

  test("is correct and shortest on random edits", () => {
    const next = random(7);
    for (let round = 0; round < 400; round++) {
      const pick = () => Array.from({ length: Math.floor(next() * 14) }, () => `${"abcd"[Math.floor(next() * 4)]}\n`);
      const a = pick();
      const b = pick();
      const hunks = diffText(a.join(""), b.join(""));
      expect(apply(a.join(""), hunks)).toBe(b.join(""));
      expect(changedLines(hunks)).toBe(a.length + b.length - 2 * lcsLength(a, b));
    }
  });

  test("past its work budget reports what is left as replaced whole, still correctly", () => {
    const a = Array.from({ length: 300 }, (_, index) => `line ${index}\n`).join("");
    const b = a.replace(/line (\d*[02468])\n/g, "changed $1\n");
    expect(changedLines(diffText(a, b))).toBe(300);
    const hunks = diffText(a, b, 1_000);
    expect(apply(a, hunks)).toBe(b);
    expect(changedLines(hunks)).toBeGreaterThan(300);
  });

  test("finds the shortest diff of a 1 MB page with scattered edits within its work budget", () => {
    const a = Array.from({ length: 40_000 }, (_, index) => `<div class="row">${index}</div>\n`).join("");
    const b = a.replace(/<div class="row">(\d*7)<\/div>/g, '<div class="row edited">$1</div>');
    const hunks = diffText(a, b);
    expect(apply(a, hunks)).toBe(b);
    expect(changedLines(hunks)).toBe(2 * 4000);
  });
});

describe("changed words", () => {
  test("marks what lies between the whole words two lines start and end with alike", () => {
    expect(changedSpan("<p>98.7%</p>", "<p>98.9%</p>")).toEqual([
      [6, 7],
      [6, 7]
    ]);
    expect(changedSpan("success rate", "failure rate")).toEqual([
      [0, 7],
      [0, 7]
    ]);
    // A word that grew is marked whole, an insertion is empty on the removed side, and so is a change of indent.
    expect(changedSpan("cat sat", "cats sat")).toEqual([
      [0, 3],
      [0, 4]
    ]);
    expect(changedSpan("Revenue grew", "Revenue grew fast")).toEqual([
      [12, 12],
      [12, 17]
    ]);
    expect(changedSpan("  x", "    x")).toEqual([
      [0, 2],
      [0, 4]
    ]);
    expect(changedSpan("café olé", "café ole")).toEqual([
      [5, 8],
      [5, 8]
    ]);
  });

  test("marks nothing in lines alike, or in lines that share no visible text", () => {
    expect(changedSpan("same", "same")).toBeNull();
    expect(changedSpan("one thing", "another")).toBeNull();
    expect(changedSpan("  one", "  two")).toBeNull();
  });

  test("pairs the removed and added lines of each run by position, and counts them", () => {
    const hunks = diffText("a\nkeep 1\nkeep 2\nb\n", "a\nkept 1\nb\nadded\n");
    const spans = pairedSpans(hunks);
    const marked = hunks.flatMap((hunk) => hunk.lines).map((line) => [line.kind, line.text, spans.get(line) ?? null]);
    expect(marked).toEqual([
      ["same", "a\n", null],
      ["removed", "keep 1\n", [0, 4]],
      ["removed", "keep 2\n", null],
      ["added", "kept 1\n", [0, 4]],
      ["same", "b\n", null],
      ["added", "added\n", null]
    ]);
    expect(lineCounts(hunks)).toEqual({ added: 2, removed: 2 });
  });
});
