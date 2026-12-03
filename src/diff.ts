/** A line-based diff: Myers' O(ND) algorithm in its linear-space form, with no dependencies. */

/** Each line keeps its own terminator, so a missing final newline counts as a change. */
export type DiffLine =
  | { kind: "same"; text: string; from: number; to: number }
  | { kind: "removed"; text: string; from: number }
  | { kind: "added"; text: string; to: number };

/** Line numbers are 1-based; a count of 0 starts at the line before, as in unified diff headers. */
export type Hunk = { fromStart: number; fromCount: number; toStart: number; toCount: number; lines: DiffLine[] };

const CONTEXT = 3;
// WHY: the search costs up to lines × changes. Past this many steps, whatever is still being
// compared is reported as replaced whole: the diff stays correct, just not the shortest.
const WORK_BUDGET = 50_000_000;

type Op = "=" | "-" | "+";

function splitLines(text: string): string[] {
  return text === "" ? [] : text.split(/(?<=\n)/);
}

/** The shortest edit script from a to b, as long as finding it stays within `budget` steps. */
function editScript(aLines: string[], bLines: string[], budget: number): Op[] {
  const ids = new Map<string, number>();
  const intern = (lines: string[]) =>
    Int32Array.from(lines, (line) => {
      let id = ids.get(line);
      if (id === undefined) {
        id = ids.size;
        ids.set(line, id);
      }
      return id;
    });
  const a = intern(aLines);
  const b = intern(bLines);
  const ops: Op[] = [];
  const push = (op: Op, count: number) => {
    for (let index = 0; index < count; index++) ops.push(op);
  };
  let work = 0;

  /** A point where some shortest path from (aStart, bStart) to (aEnd, bEnd) crosses its middle, or null for none within budget. */
  function middle(aStart: number, aEnd: number, bStart: number, bEnd: number): { x: number; y: number } | null {
    const n = aEnd - aStart;
    const m = bEnd - bStart;
    const maxD = Math.ceil((n + m) / 2);
    const offset = maxD;
    const size = 2 * maxD + 2;
    // forward[offset + k] is the furthest x reached on diagonal k from the start, reverse[…] from the end.
    const forward = new Int32Array(size).fill(-1);
    const reverse = new Int32Array(size).fill(-1);
    forward[offset + 1] = 0;
    reverse[offset + 1] = 0;
    const delta = n - m;
    const checkForward = delta % 2 !== 0;
    let forwardStart = 0;
    let forwardEnd = 0;
    let reverseStart = 0;
    let reverseEnd = 0;
    for (let d = 0; d < maxD && work <= budget; d++) {
      for (let k = -d + forwardStart; k <= d - forwardEnd; k += 2) {
        const at = offset + k;
        let x = k === -d || (k !== d && forward[at - 1] < forward[at + 1]) ? forward[at + 1] : forward[at - 1] + 1;
        let y = x - k;
        const from = x;
        while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
          x++;
          y++;
        }
        work += x - from + 1;
        forward[at] = x;
        if (x > n) forwardEnd += 2;
        else if (y > m) forwardStart += 2;
        else if (checkForward) {
          const opposite = offset + delta - k;
          if (opposite >= 0 && opposite < size && reverse[opposite] !== -1 && x >= n - reverse[opposite]) {
            return { x: aStart + x, y: bStart + y };
          }
        }
      }
      for (let k = -d + reverseStart; k <= d - reverseEnd; k += 2) {
        const at = offset + k;
        let x = k === -d || (k !== d && reverse[at - 1] < reverse[at + 1]) ? reverse[at + 1] : reverse[at - 1] + 1;
        let y = x - k;
        const from = x;
        while (x < n && y < m && a[aEnd - 1 - x] === b[bEnd - 1 - y]) {
          x++;
          y++;
        }
        work += x - from + 1;
        reverse[at] = x;
        if (x > n) reverseEnd += 2;
        else if (y > m) reverseStart += 2;
        else if (!checkForward) {
          const opposite = offset + delta - k;
          if (opposite >= 0 && opposite < size && forward[opposite] !== -1 && forward[opposite] >= n - x) {
            return { x: aStart + forward[opposite], y: bStart + forward[opposite] - (opposite - offset) };
          }
        }
      }
    }
    return null;
  }

  function compare(aStart: number, aEnd: number, bStart: number, bEnd: number): void {
    while (aStart < aEnd && bStart < bEnd && a[aStart] === b[bStart]) {
      ops.push("=");
      aStart++;
      bStart++;
    }
    let common = 0;
    while (aEnd > aStart && bEnd > bStart && a[aEnd - 1] === b[bEnd - 1]) {
      aEnd--;
      bEnd--;
      common++;
    }
    const split = aStart < aEnd && bStart < bEnd ? middle(aStart, aEnd, bStart, bEnd) : null;
    if (split) {
      compare(aStart, split.x, bStart, split.y);
      compare(split.x, aEnd, split.y, bEnd);
    } else {
      push("-", aEnd - aStart);
      push("+", bEnd - bStart);
    }
    push("=", common);
  }

  compare(0, a.length, 0, b.length);
  return ops;
}

/** Every line of both texts in order; within each run of changes, the removed lines come before the added ones. */
function diffLines(a: string[], b: string[], budget: number): DiffLine[] {
  const lines: DiffLine[] = [];
  let removed: DiffLine[] = [];
  let added: DiffLine[] = [];
  // WHY: a run can hold hundreds of thousands of lines, and V8 throws on that many spread arguments.
  const flush = () => {
    for (const line of removed) lines.push(line);
    for (const line of added) lines.push(line);
    removed = [];
    added = [];
  };
  let i = 0;
  let j = 0;
  for (const op of editScript(a, b, budget)) {
    if (op === "-") {
      removed.push({ kind: "removed", text: a[i], from: i + 1 });
      i++;
    } else if (op === "+") {
      added.push({ kind: "added", text: b[j], to: j + 1 });
      j++;
    } else {
      flush();
      lines.push({ kind: "same", text: a[i], from: i + 1, to: j + 1 });
      i++;
      j++;
    }
  }
  flush();
  return lines;
}

/** The changes from a to b as hunks with three lines of context, empty when the texts are equal. */
export function diffText(a: string, b: string, budget = WORK_BUDGET): Hunk[] {
  const lines = diffLines(splitLines(a), splitLines(b), budget);
  // before[i] counts the lines of each text ahead of lines[i].
  const before = [{ from: 0, to: 0 }];
  for (const line of lines) {
    const last = before[before.length - 1];
    before.push({ from: last.from + (line.kind === "added" ? 0 : 1), to: last.to + (line.kind === "removed" ? 0 : 1) });
  }
  const changed = lines.flatMap((line, index) => (line.kind === "same" ? [] : [index]));
  const hunks: Hunk[] = [];
  for (let at = 0; at < changed.length; at++) {
    const first = changed[at];
    while (at + 1 < changed.length && changed[at + 1] - changed[at] <= 2 * CONTEXT + 1) at++;
    const start = Math.max(0, first - CONTEXT);
    const end = Math.min(lines.length, changed[at] + CONTEXT + 1);
    const fromCount = before[end].from - before[start].from;
    const toCount = before[end].to - before[start].to;
    hunks.push({
      fromStart: before[start].from + (fromCount > 0 ? 1 : 0),
      fromCount,
      toStart: before[start].to + (toCount > 0 ? 1 : 0),
      toCount,
      lines: lines.slice(start, end)
    });
  }
  return hunks;
}

export function lineCounts(hunks: Hunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "added") added++;
      else if (line.kind === "removed") removed++;
    }
  }
  return { added, removed };
}

export type Span = [start: number, end: number];

// A word, a run of white space, or any other single character.
const TOKEN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;

/**
 * What differs between two lines, in each of them: everything between the whole words they start and end with
 * alike. Null when nothing differs, or when they share no visible text, so an unrelated pair is not all marked.
 */
export function changedSpan(a: string, b: string): [Span, Span] | null {
  const ta = a.match(TOKEN) ?? [];
  const tb = b.match(TOKEN) ?? [];
  let head = 0;
  while (head < ta.length && head < tb.length && ta[head] === tb[head]) head++;
  let tail = 0;
  while (tail < ta.length - head && tail < tb.length - head && ta[ta.length - 1 - tail] === tb[tb.length - 1 - tail]) tail++;
  const kept = [...ta.slice(0, head), ...ta.slice(ta.length - tail)].join("");
  if ((head === ta.length && head === tb.length) || !/\S/.test(kept)) return null;
  const start = ta.slice(0, head).join("").length;
  const end = (tokens: string[], text: string) => text.length - tokens.slice(tokens.length - tail).join("").length;
  return [
    [start, end(ta, a)],
    [start, end(tb, b)]
  ];
}

/** The changed span of each removed line paired with an added one, by position within each run of changes, and of that added line. */
export function pairedSpans(hunks: Hunk[]): Map<DiffLine, Span> {
  const spans = new Map<DiffLine, Span>();
  const bare = (line: DiffLine) => line.text.replace(/\r?\n$/, "");
  for (const hunk of hunks) {
    let removed: DiffLine[] = [];
    let added: DiffLine[] = [];
    const pair = () => {
      for (let index = 0; index < Math.min(removed.length, added.length); index++) {
        const found = changedSpan(bare(removed[index]), bare(added[index]));
        if (!found) continue;
        spans.set(removed[index], found[0]);
        spans.set(added[index], found[1]);
      }
      removed = [];
      added = [];
    };
    for (const line of hunk.lines) {
      if (line.kind === "removed") {
        if (added.length) pair();
        removed.push(line);
      } else if (line.kind === "added") added.push(line);
      else pair();
    }
    pair();
  }
  return spans;
}

const PREFIX: Record<DiffLine["kind"], string> = { same: " ", removed: "-", added: "+" };

export function hunkHeader(hunk: Hunk): string {
  return `@@ -${hunk.fromStart},${hunk.fromCount} +${hunk.toStart},${hunk.toCount} @@`;
}

/** The hunks as a unified diff, the format `patch` and `git apply` read; empty when there are none. */
export function unifiedDiff(fromLabel: string, toLabel: string, hunks: Hunk[]): string {
  if (hunks.length === 0) return "";
  const body = hunks.map((hunk) =>
    [
      `${hunkHeader(hunk)}\n`,
      ...hunk.lines.map((line) => `${PREFIX[line.kind]}${line.text}${line.text.endsWith("\n") ? "" : "\n\\ No newline at end of file\n"}`)
    ].join("")
  );
  return `--- ${fromLabel}\n+++ ${toLabel}\n${body.join("")}`;
}
