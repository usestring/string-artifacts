import { describe, expect, test } from "bun:test";

import { tableGrid } from "./browser/page_parts";
import { sha256Hex } from "./crypto_helpers";
import { planPointDelete, type PointDelete } from "./point_delete";

/** What the edit script reports for a part whose shown text is `text`, as the page shows its source. */
type Reported = { text: string; preceding?: string; following?: string; occurrence?: number; count?: number; column?: number; rows?: number };

async function plan(html: string, target: PointDelete["target"], tag: string, reported: Reported) {
  const { text, preceding = "", following = "", occurrence = 1, count = 1, ...rest } = reported;
  return planPointDelete(html, { target, tag, digest: await sha256Hex(text), preceding, following, occurrence, count, ...rest });
}
const deleted = async (html: string, tag: string, reported: Reported) => (await plan(html, "element", tag, reported)).content;
async function refusal(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
}

const TOTALS = `<!doctype html><table>
  <caption>Totals</caption>
  <colgroup><col class="item"><col class="qty"><col class="price"></colgroup>
  <thead><tr><th>Item</th><th>Qty</th><th>Price</th></tr></thead>
  <tbody>
    <tr><td>Pens</td><td>2</td><td>4.00</td></tr>
    <tr><td>Ink</td><td>1</td><td>9.50</td></tr>
  </tbody>
</table>
<p>Prices include tax.</p>`;

describe("planPointDelete", () => {
  test("takes out one element, and the line it is alone on, leaving every other byte as it was", async () => {
    const html = "<!doctype html><body>\n  <h1>Plan</h1>\n  <p>First step.</p>\n  <p>Second step.</p>\n</body>";
    const result = await plan(html, "element", "p", { text: "First step.", preceding: "Plan", following: "Second step." });
    expect(result).toEqual({ content: "<!doctype html><body>\n  <h1>Plan</h1>\n  <p>Second step.</p>\n</body>", message: "Deleted paragraph “First step.”", removed: "First step." });
    // Not alone on its line, only the element goes; inside <pre> its line stays too.
    expect(await deleted("<p>A</p> <p>B</p>", "p", { text: "B", preceding: "A" })).toBe("<p>A</p> ");
    expect(await deleted("<pre>top\n<b>bold</b>\nend</pre>", "b", { text: "bold", preceding: "top\n", following: "\nend" })).toBe("<pre>top\n\nend</pre>");
    expect(await deleted('<ul>\r\n\t<li>A</li>\r\n\t<li>B</li>\r\n</ul>', "li", { text: "A" , following: "B" })).toBe("<ul>\r\n\t<li>B</li>\r\n</ul>");
  });

  test("places the ends the source leaves out: an unclosed p, li, dt, dd and option, and a heading closed by another", async () => {
    expect(await deleted("<ul><li>A<li>B<li>C</ul>", "li", { text: "B", preceding: "A", following: "C" })).toBe("<ul><li>A<li>C</ul>");
    expect(await deleted("<p>One<p>Two<div>Box</div>", "p", { text: "Two", preceding: "One", following: "Box" })).toBe("<p>One<div>Box</div>");
    expect(await deleted("<dl><dt>Term<dd>Meaning<dt>Next</dl>", "dd", { text: "Meaning", preceding: "Term", following: "Next" })).toBe("<dl><dt>Term<dt>Next</dl>");
    expect(await deleted("<h1>Title</h2><p>Body</p>", "h1", { text: "Title", following: "Body" })).toBe("<p>Body</p>");
    expect(await deleted("<ul><li><p>Item<li>Next</ul>", "li", { text: "Item", following: "Next" })).toBe("<ul><li>Next</ul>");
    expect(await deleted("<div><span>Text</div><p>After</p>", "span", { text: "Text", following: "After" })).toBe("<div></div><p>After</p>");
  });

  test("reads void elements, self-closing SVG, comments and attributes holding > or quotes as the parser does", async () => {
    const image = await plan('<p>A<br>B</p><img src="logo.png" alt="Logo"><p>C</p>', "element", "img", { text: "", preceding: "B", following: "C" });
    expect([image.content, image.message]).toEqual(["<p>A<br>B</p><p>C</p>", "Deleted image “Logo”"]);
    expect(await deleted(`<div title="a > b" data-q='"x"' data-r=c>d>Hi</div><p>z</p>`, "div", { text: "d>Hi", following: "z" })).toBe("<p>z</p>");
    expect(await deleted('<a href=/x/>Link</a><p>z</p>', "a", { text: "Link", following: "z" })).toBe("<p>z</p>");
    expect(await deleted('<svg viewBox="0 0 2 2"><path d="M0 0"/><g><rect/></g><text>Chart</text></svg><p>z</p>', "svg", { text: "Chart", following: "z" })).toBe("<p>z</p>");
    expect(await deleted("<!-- <p>Real</p> --><p>Real</p>", "p", { text: "Real" })).toBe("<!-- <p>Real</p> -->");
    expect(await deleted("<div/>Inside</div><p>z</p>", "div", { text: "Inside", following: "z" })).toBe("<p>z</p>");
    expect(await refusal(() => plan("<!-- <p>Gone</p> --><p>Kept</p>", "element", "p", { text: "Gone", following: "Kept" }))).toBe(
      "That part isn't in the page's source; a script may write it"
    );
  });

  test("tells identical parts apart by the text beside them and their place, and refuses a count the source doesn't hold", async () => {
    const twice = "<p>A</p><p>Same</p><p>B</p><p>A</p><p>Same</p><p>B</p>";
    expect(await deleted(twice, "p", { text: "Same", preceding: "A", following: "B", occurrence: 2, count: 2 })).toBe("<p>A</p><p>Same</p><p>B</p><p>A</p><p>B</p>");
    expect(await refusal(() => plan(twice, "element", "p", { text: "Same", preceding: "A", following: "B", count: 1 }))).toBe("That part is on the page once but in its source twice");
    expect(await refusal(() => plan(twice, "element", "p", { text: "Same", preceding: "Z", following: "B" }))).toBe(
      "The text beside this part doesn't match the page's source; a script may change it"
    );
  });

  test("refuses a part a script writes, and one beside text a script writes", async () => {
    const html = '<p>Intro</p><div id="chart"></div><script>chart.innerHTML = "<p>Live</p>"</script><p>Outro</p>';
    expect(await refusal(() => plan(html, "element", "p", { text: "Live", preceding: "Intro", following: "Outro" }))).toBe("That part isn't in the page's source; a script may write it");
    expect(await refusal(() => plan(html, "element", "p", { text: "Outro", preceding: "Live" }))).toBe("The text beside this part doesn't match the page's source; a script may change it");
    expect(await deleted(html, "p", { text: "Outro", preceding: "Intro" })).toBe(html.replace("<p>Outro</p>", ""));
  });

  test("never takes out what the page never shows, or a part holding a script, style or template; a form or an iframe may go", async () => {
    for (const tag of ["html", "head", "body", "script", "style", "template", "tbody", "col"]) {
      expect(await refusal(() => plan("<p>x</p>", "element", tag, { text: "" }))).toBe(`A <${tag}> can't be deleted here; ask an agent to remove it`);
    }
    for (const inside of ["<script>draw()</script>", "<style>p { color: red }</style>", "<template><p>Row</p></template>", '<link rel="stylesheet" href="a.css">']) {
      const name = inside.match(/^<(\w+)/)?.[1];
      expect(await refusal(() => plan(`<section><h2>Chart</h2>${inside}</section>`, "element", "section", { text: "Chart" }))).toBe(
        `That part holds a <${name}>, which the page doesn't show; ask an agent to remove it`
      );
    }
    expect(await refusal(() => plan("<svg><style>p { color: red }</style><circle/></svg><p>z</p>", "element", "svg", { text: "", following: "z" }))).toBe(
      "That part holds a <style>, which the page doesn't show; ask an agent to remove it"
    );
    expect(await deleted('<form action="/s"><input name="q"><button>Go</button></form><p>z</p>', "form", { text: "Go", following: "z" })).toBe("<p>z</p>");
    expect(await deleted('<iframe src="https://example.com/embed">Fallback</iframe><p>z</p>', "iframe", { text: "", following: "z" })).toBe("<p>z</p>");
  });

  test("deletes a whole table, named by its caption, and a row, named by its place", async () => {
    const table = await plan(TOTALS, "element", "table", { text: "Totals ItemQtyPrice Pens24.00 Ink19.50", following: "Prices include tax." });
    expect([table.content, table.message]).toEqual(["<!doctype html>\n<p>Prices include tax.</p>", "Deleted table “Totals”"]);
    const row = await plan(TOTALS, "row", "tr", { text: "Pens24.00", preceding: "Price", following: "Ink" });
    expect(row.content).toBe(TOTALS.replace("    <tr><td>Pens</td><td>2</td><td>4.00</td></tr>\n", ""));
    expect([row.message, row.removed]).toEqual(["Deleted row 2 of table “Totals”", "Pens · 2 · 4.00"]);
    expect((await plan("<table><td>1<td>2<tr><td>3<td>4</table>", "row", "tr", { text: "12", following: "3" })).content).toBe("<table><tr><td>3<td>4</table>");
    const implied = "<table><tr><td>1<td>2<tr><td>3<td>4</table>";
    expect((await plan(implied, "row", "tr", { text: "34", preceding: "2" })).content).toBe("<table><tr><td>1<td>2</table>");
    expect((await plan(implied, "row", "tr", { text: "12", following: "3" })).message).toBe("Deleted row 1 of a table");
    expect((await plan(implied, "element", "table", { text: "1234" })).message).toBe("Deleted table “1 · 2”");
  });

  test("deletes a column from every section, with its <col>, and only from its own table", async () => {
    const column = await plan(TOTALS, "column", "td", { text: "2", preceding: "Pens", following: "4.00", column: 2, rows: 3 });
    expect(column.content).toBe(
      TOTALS.replace('<col class="qty">', "").replace("<th>Qty</th>", "").replace("<td>2</td>", "").replace("<td>1</td>", "")
    );
    expect([column.message, column.removed]).toEqual(["Deleted column 2 of table “Totals”", "Qty · 2 · 1"]);
    const nested = "<table><tr><td>a<table><tr><td>x<td>y</table><td>b<tr><td>c<td>d</table>";
    expect((await plan(nested, "column", "td", { text: "b", preceding: "y", following: "c", column: 2, rows: 2 })).content).toBe("<table><tr><td>a<table><tr><td>x<td>y</table><tr><td>c</table>");
    expect((await plan(nested, "column", "td", { text: "y", preceding: "x", following: "b", column: 2, rows: 1 })).content).toBe("<table><tr><td>a<table><tr><td>x</table><td>b<tr><td>c<td>d</table>");
    expect((await plan(nested, "row", "tr", { text: "cd", preceding: "b" })).content).toBe("<table><tr><td>a<table><tr><td>x<td>y</table><td>b</table>");
    expect((await plan("<table><colgroup><col></colgroup><tr><td>1<td>2</table>", "column", "td", { text: "1", following: "2", column: 1, rows: 1 })).content).toBe(
      "<table><tr><td>2</table>"
    );
  });

  test("refuses a column or row that spans, rows of different widths, the last row or column, and a table the page shows differently", async () => {
    const cases: [string, PointDelete["target"], string, Reported, string][] = [
      ["<table><tr><td colspan=2>Wide<tr><td>3<td>4</table>", "column", "td", { text: "4", preceding: "3", column: 2, rows: 2 }, "A cell in row 1 spans column 2; ask an agent to change the table"],
      ["<table><tr><td rowspan=2>Tall<td>2<tr><td>4</table>", "column", "td", { text: "Tall", following: "2", column: 1, rows: 2 }, "A cell in row 1 spans column 1; ask an agent to change the table"],
      ["<table><tr><td rowspan=2>Tall<td>2<tr><td>4</table>", "row", "tr", { text: "4", preceding: "2" }, "A cell spans row 2 and the one beside it; ask an agent to change the table"],
      ["<table><tr><td>1<td>2<tr><td>3</table>", "column", "td", { text: "1", following: "2", column: 1, rows: 2 }, "The table's rows have different numbers of cells; ask an agent to change it"],
      ["<table><col span=2><tr><td>1<td>2</table>", "column", "td", { text: "2", preceding: "1", column: 2, rows: 1 }, "A <col> spans column 2; ask an agent to change the table"],
      ["<table><tr><td>Only<td>2</table>", "row", "tr", { text: "Only2" }, "That's the table's only row; delete the table instead"],
      ["<table><tr><td>1<tr><td>2</table>", "column", "td", { text: "1", following: "2", column: 1, rows: 2 }, "That's the table's only column; delete the table instead"],
      ["<table><tr><td>1<td>2</table>", "column", "td", { text: "2", preceding: "1", column: 2, rows: 3 }, "That table has 3 rows on the page but 1 row in its source"],
      ["<table><tr><td>1<td>2</table>", "column", "td", { text: "2", preceding: "1", column: 1, rows: 1 }, "That cell is in column 1 on the page but 2 in its source"]
    ];
    for (const [html, target, tag, reported, message] of cases) {
      expect({ html, target, message: await refusal(() => plan(html, target, tag, reported)) }).toEqual({ html, target, message });
    }
  });

  test("refuses a page where the browser builds what its source doesn't say, naming the line", async () => {
    const cases: [string, string][] = [
      ["<p><b>Bold\n<p>Next</p>", "Line 2 has a <b> left open across other elements, which the browser opens again"],
      ["<div>\n</p>\n</div>", "Line 2 has a </p> with no paragraph open, where the browser adds one"],
      ["<table><tr><td>1</td></tr>Stray</table>", "Line 1 has text the browser moves out of its table"],
      ["<table><div>Moved</div><tr><td>1</table>", "Line 1 has a <div> the browser moves out of its table"],
      ["<p><b>One<i>Two</b>Three</i></p>", "Line 1 has a </b> that closes other elements, which the browser rebuilds"],
      ["<select><div>x</div></select>", "Line 1 has a <div> inside a <select>"],
      ["<svg><p>x</p></svg>", "Line 1 has a <p> inside SVG or MathML"],
      ["<td>Loose</td>", "Line 1 has a <td> outside a table, which the browser leaves out"]
    ];
    for (const [html, start] of cases) {
      expect({ html, message: await refusal(() => plan(html, "element", "p", { text: "Next" })) }).toEqual({ html, message: `${start}, so this page's parts can't be placed exactly; ask an agent to change it` });
    }
    // A formatting element closed before anything else follows is never opened again, so the page reads exactly.
    expect(await deleted("<p><b>Bold</p></b><p>Next</p>", "p", { text: "Next", preceding: "Bold" })).toBe("<p><b>Bold</p></b>");
  });

  test("names a part and records what went with the text of each block kept apart", async () => {
    const html = "<section><h2>Budget</h2><p>Costs <b>rose</b>.</p><table><tr><td>a<td>b</table></section>";
    const result = await plan(html, "element", "section", { text: "BudgetCosts rose.ab" });
    expect([result.message, result.removed]).toEqual(["Deleted section “Budget Costs rose. a b”", "Budget Costs rose. a b"]);
  });

  test("reads HTML inside SVG's foreignObject as the parser does, so a page with one still places its parts", async () => {
    const html = '<svg><foreignObject width="80" height="20"><div><span>Label</span></div></foreignObject></svg><p>Below</p>';
    expect(await deleted(html, "p", { text: "Below", preceding: "Label" })).toBe(html.replace("<p>Below</p>", ""));
  });

  test("refuses a delete that would not read back as exactly that removal", async () => {
    expect(await refusal(() => plan("<pre><b>x</b>\nline</pre>", "element", "b", { text: "x", following: "\nline" }))).toBe(
      "That part can't be deleted exactly here; ask an agent to change the page"
    );
  });
});

describe("tableGrid", () => {
  test("places spanning cells across the columns and rows they cover, within their section", () => {
    const one = { colspan: 1, rowspan: 1 };
    expect(tableGrid([[[{ colspan: 2, rowspan: 1 }], [one, one]]])).toEqual([[[0, 0], [0, 0]], [[1, 0], [1, 1]]]);
    expect(tableGrid([[[{ colspan: 1, rowspan: 2 }, one], [one]]])).toEqual([[[0, 0], [0, 1]], [[0, 0], [1, 0]]]);
    expect(tableGrid([[[{ colspan: 1, rowspan: 0 }, one], [one]], [[one, one]]])).toEqual([[[0, 0], [0, 1]], [[0, 0], [1, 0]], [[2, 0], [2, 1]]]);
  });
});
