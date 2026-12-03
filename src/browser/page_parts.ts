// What the edit script and the server both know about the parts of a page a person may delete: which parts never go,
// what they are called, how their text is compared, and where a table's cells sit in its grid.

/** Parts a person never deletes in the browser: the page's frame, a table's insides, and elements it never shows. */
export const NOT_DELETABLE = [
  "html", "head", "body", "thead", "tbody", "tfoot", "colgroup", "col", "script", "style", "title", "noembed", "noframes", "noscript", "plaintext", "template",
  "link", "meta", "base", "param", "source", "track"
];
/** What a part may not hold to be deleted, since removing it changes parts of the page nobody sees. */
export const HOLDS_UNSEEN = ["script", "style", "link", "meta", "base", "template"];

const MAX_QUOTED = 60;

const PART_NAMES: Record<string, string> = {
  p: "paragraph", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading", ul: "list", ol: "list", dl: "list",
  li: "list item", dt: "term", dd: "description", img: "image", picture: "image", svg: "image", figure: "figure", figcaption: "caption",
  caption: "caption", table: "table", tr: "row", blockquote: "quote", pre: "code block", code: "code", section: "section", article: "article",
  aside: "aside", nav: "menu", header: "header", footer: "footer", form: "form", iframe: "frame", video: "video", audio: "audio", canvas: "canvas",
  hr: "line", a: "link", button: "button", details: "details", summary: "summary", label: "label", input: "field", select: "field", textarea: "field"
};

/** Elements that start a line of their own, whose text a part's name keeps apart from the text around it. */
export const BLOCK_TAGS = [
  "address", "article", "aside", "blockquote", "caption", "dd", "details", "dialog", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "li", "main", "nav", "ol", "p", "pre", "section", "summary", "table", "tbody", "td", "tfoot",
  "th", "thead", "tr", "ul"
];

/** What the page calls a part with this tag, such as "paragraph" for p; "block" for one it has no word for. */
export const partName = (tag: string) => PART_NAMES[tag] ?? "block";

/** Text with each run of whitespace made one space, and none at either end. */
export const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();
export const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
export const quoted = (text: string) => `“${clip(text, MAX_QUOTED)}”`;
export const times = (count: number) => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`);


/** A cell's spans as the parser reads its colspan and rowspan; a rowspan of 0 runs to the end of its section. */
export type CellSpans = { colspan: number; rowspan: number };

/**
 * Which cell holds each column of each row of a table, given as its sections in order, each a list of rows of cells: a
 * slot names its cell as [row, cell], counting rows across sections. A cell spanning rows holds its columns in the rows
 * below it, within its section; a slot no cell holds is empty.
 */
export function tableGrid(sections: CellSpans[][][]): [number, number][][] {
  const grid: [number, number][][] = [];
  for (const rows of sections) {
    const first = grid.length;
    const last = first + rows.length - 1;
    for (const _ of rows) grid.push([]);
    rows.forEach((cells, index) => {
      const row = first + index;
      let column = 0;
      cells.forEach(({ colspan, rowspan }, cell) => {
        while (grid[row][column]) column++;
        const through = rowspan === 0 ? last : Math.min(row + rowspan - 1, last);
        for (let below = row; below <= through; below++) for (let at = column; at < column + colspan; at++) grid[below][at] ??= [row, cell];
        column += colspan;
      });
    });
  }
  return grid;
}

/** The column a row's cell starts in, from 0, in a table's grid; -1 when the grid has no such cell. */
export const columnOf = (grid: [number, number][][], row: number, cell: number) => grid[row]?.findIndex((slot) => slot?.[0] === row && slot[1] === cell) ?? -1;
