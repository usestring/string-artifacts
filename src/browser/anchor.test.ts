import { describe, expect, test } from "bun:test";

import { describeSpan, locateQuote, parseAnchor, type Anchor } from "./anchor";

/** The anchor a selection of `quote` in `text` makes, as the page's script builds it. */
function selecting(text: string, quote: string, occurrence = 0): Anchor {
  let start = -1;
  for (let seen = 0; seen <= occurrence; seen++) start = text.indexOf(quote, start + 1);
  return { selectors: describeSpan(text, { start, end: start + quote.length }) };
}

const found = (text: string, anchor: Anchor) => {
  const span = locateQuote(text, anchor);
  return span && text.slice(span.start, span.end);
};

describe("a selection comment made on v1", () => {
  const v1 = "Q3 summary. Revenue grew 12% over Q2, led by enterprise renewals. Costs were flat.";
  const anchor = selecting(v1, "grew 12% over Q2");

  test("is anchored on v2 where its text survives, moved and reflowed", () => {
    const v2 = "Highlights first.\n\nQ3 summary. Revenue   grew 12%\n over Q2, led by enterprise renewals and a new region. Costs were flat.";
    expect(found(v2, anchor)).toBe("grew 12%\n over Q2");
    expect(found(v1, anchor)).toBe("grew 12% over Q2");
  });

  test("is orphaned on v2 where its text is gone", () => {
    expect(locateQuote("Q3 summary. Revenue grew 9% over Q2. Costs were flat.", anchor)).toBeNull();
    expect(locateQuote("", anchor)).toBeNull();
  });

  test("finds the right one of a repeated quote by the text around it, then by where it was", () => {
    const text = "Plan A: ship it. Plan B: wait. Plan C: ship it, then wait.";
    const second = selecting(text, "ship it", 1);
    const moved = `Preface. ${text}`;
    const span = locateQuote(moved, second);
    expect(span?.start).toBe(moved.lastIndexOf("ship it"));
    // With no context to tell them apart, the occurrence nearest its old position wins.
    const last = text.lastIndexOf("ship it");
    const bare: Anchor = { selectors: [{ type: "TextQuoteSelector", exact: "ship it" }, { type: "TextPositionSelector", start: last, end: last + 7 }] };
    expect(locateQuote(text, bare)?.start).toBe(last);
  });

  test("an anchor with no quote, a pin, has nothing to find in the text", () => {
    expect(locateQuote(v1, { selectors: [{ type: "CssSelector", value: "main > p" }], point: { x: 0.5, y: 0.2 } })).toBeNull();
  });
});

describe("parseAnchor", () => {
  test("keeps what it knows and refuses everything else, naming why", () => {
    const anchor: Anchor = { selectors: [{ type: "TextQuoteSelector", exact: "grew", prefix: "Revenue ", suffix: " 12%" }, { type: "CssSelector", value: "p:nth-of-type(2)" }], point: { x: 0.25, y: 1 } };
    expect(parseAnchor(anchor)).toEqual({ ok: true, anchor });
    const refused: [unknown, string][] = [
      ["x", "anchor must be an object: { selectors, point }"],
      [{ selectors: [] }, "anchor needs a selector or a point"],
      [{ selectors: [{ type: "XPathSelector", value: "//p" }] }, "anchor.selectors takes TextQuoteSelector, TextPositionSelector and CssSelector"],
      [{ selectors: [{ type: "TextQuoteSelector", exact: " " }] }, "a TextQuoteSelector needs the exact text it quotes"],
      [{ selectors: [{ type: "TextQuoteSelector", exact: "a" }, { type: "TextQuoteSelector", exact: "b" }] }, "anchor.selectors has two of TextQuoteSelector"],
      [{ selectors: [{ type: "TextPositionSelector", start: 4, end: 4 }] }, "a TextPositionSelector's start and end are whole numbers, end after start"],
      [{ point: { x: 1.5, y: 0 } }, "anchor.point's x and y are fractions of the page from 0 to 1"],
      [{ point: { x: 0, y: 0 }, note: "hi" }, 'anchor has an unknown field "note"'],
      [{ selectors: [{ type: "CssSelector", value: "p", script: "alert(1)" }] }, 'a CssSelector has an unknown field "script"'],
      [{ selectors: [{ type: "TextQuoteSelector", exact: "x".repeat(1100) }] }, "anchor is larger than 1024 bytes; quote less text"]
    ];
    for (const [value, reason] of refused) expect(parseAnchor(value)).toEqual({ ok: false, reason });
  });

  test("describeSpan keeps up to 32 characters either side, and none past the text's ends", () => {
    const text = `${"a".repeat(40)}QUOTE${"b".repeat(5)}`;
    const [quote, position] = describeSpan(text, { start: 40, end: 45 });
    expect(quote).toEqual({ type: "TextQuoteSelector", exact: "QUOTE", prefix: "a".repeat(32), suffix: "bbbbb" });
    expect(position).toEqual({ type: "TextPositionSelector", start: 40, end: 45 });
    expect(describeSpan("QUOTE", { start: 0, end: 5 })[0]).toEqual({ type: "TextQuoteSelector", exact: "QUOTE" });
  });
});
