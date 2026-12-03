// The script the content host adds to an artifact's entry page in edit mode, public/__edit.js once built. A click on
// a text wraps that one text node in a plain-text editable span; Enter, Tab or a click elsewhere hands the change to
// the viewer page, which saves it, and Escape puts the text back. In select mode a click selects a part of the page
// instead, which the viewer page can widen and delete. While it runs, the page's own handlers get no clicks, and no
// keys while a text is open, so links and buttons do nothing but edit.
import { EDIT_CONTEXT, EDIT_HANDLE, fitsMessage, HIDDEN_TEXT, historyStep, isEditStep, MAX_EDIT_TEXT, message, readMessage, type DeleteTarget, type EditStep } from "./messages";
import { sha256Hex } from "../crypto_helpers";
import { BLOCK_TAGS, clip, collapsed, columnOf, NOT_DELETABLE, partName, tableGrid } from "./page_parts";

const SKIPPED = HIDDEN_TEXT.join(", ");
const BLOCKS = BLOCK_TAGS.join(", ");
/** Elements showing another document, which take the pointer's events in select mode unless this script takes them first. */
const EMBEDDED = "iframe, embed, object";
const SELECTING = "data-string-artifacts-selecting";
const ATTRIBUTE = "data-string-artifacts-edit";
const HOVER = "string-artifacts-edit";
const HOVERED = "data-string-artifacts-hovered";
const SELECTED = "data-string-artifacts-selected";
const HTML = "http://www.w3.org/1999/xhtml";
const MAX_LABEL = 40;
const MAX_HISTORY = 200;
/** Typing this soon after the last change undoes together with it. */
const TYPING_MS = 600;
const BLOCKED = /^(insertParagraph|insertLineBreak|insertFromDrop|insertLink|insertOrderedList|insertUnorderedList|insertHorizontalRule|format)/;

/** The text being edited, inside its span, with its typing so far; history[0] is the text as it was. */
type Open = { node: Text; span: HTMLElement; handle: string; history: string[]; at: number; typedAt: number };
/** A selected part: an element, a table row, or the column of `cell`; a row picked through a cell keeps it. */
type Selection = { target: DeleteTarget; element: Element; cell: HTMLTableCellElement | null };
/** What a delete took out of the page, in document order, with where each was, to put back on an undo. */
type Removal = { node: Element; parent: Node; next: Node | null }[];

const isCell = (element: Element | null): element is HTMLTableCellElement => element?.localName === "td" || element?.localName === "th";
const childrenNamed = (element: Element, ...names: string[]) => [...element.children].filter((child) => names.includes(child.localName));

/** A table's rows, section by section, and which cell holds each column of each, as the server reads them. */
function tableOf(table: Element): { rows: Element[]; cells: (row: Element) => HTMLTableCellElement[]; grid: [number, number][][] } {
  const sections = childrenNamed(table, "thead", "tbody", "tfoot").map((section) => childrenNamed(section, "tr"));
  const cells = (row: Element) => childrenNamed(row, "td", "th") as HTMLTableCellElement[];
  const grid = tableGrid(sections.map((rows) => rows.map((row) => cells(row).map((cell) => ({ colspan: cell.colSpan, rowspan: cell.rowSpan })))));
  return { rows: sections.flat(), cells, grid };
}

/** Where a cell is in its table: its row, its column from 0, and the table; null when it is in none. */
function placeOf(cell: HTMLTableCellElement): { table: Element; row: number; column: number } | null {
  const table = cell.closest("table");
  const parent = cell.parentElement;
  if (!table || !parent) return null;
  const { rows, cells, grid } = tableOf(table);
  const row = rows.indexOf(parent);
  const column = columnOf(grid, row, cells(parent).indexOf(cell));
  return row === -1 || column === -1 ? null : { table, row, column };
}

/** The cells a column's delete takes out, with the <col> for it or the colgroup holding only that, in document order. */
function columnParts(cell: HTMLTableCellElement): Element[] {
  const place = placeOf(cell);
  if (!place) return [];
  const { rows, cells, grid } = tableOf(place.table);
  const parts = new Set<Element>(grid.flatMap((slots) => (slots[place.column] ? [cells(rows[slots[place.column][0]])[slots[place.column][1]]] : [])));
  let position = 0;
  for (const colgroup of childrenNamed(place.table, "colgroup")) {
    const cols = childrenNamed(colgroup, "col") as HTMLTableColElement[];
    for (const col of cols) {
      if (position === place.column && col.span === 1) parts.add(cols.length === 1 ? colgroup : col);
      position += col.span;
    }
    if (cols.length === 0) position += (colgroup as HTMLTableColElement).span;
  }
  return [...parts].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
}


function start(app: string): void {
  const post = (kind: string, fields: Record<string, unknown> = {}) => window.parent.postMessage(message(kind, fields), app);
  /** Every text this script handed over, by its handle, and each text's own before a save the viewer page has not confirmed. */
  const handles = new Map<string, Text>();
  const unsaved = new Map<Text, string>();
  let open: Open | null = null;
  let counter = 0;
  let holding = false;
  let hovered: Text | null = null;
  let hoverFrame = 0;
  let reported = "";
  let selecting = false;
  let selection: Selection | null = null;
  let hoveredPart: Element | null = null;
  /** Deletes the viewer page has not answered yet, and those it saved, by their handles. */
  const deleting = new Map<string, Selection>();
  const removals = new Map<string, Removal>();

  const style = document.createElement("style");
  style.textContent = `[${ATTRIBUTE}] { outline: 2px solid #0647d4; outline-offset: 2px; border-radius: 2px; }
::highlight(${HOVER}) { background-color: rgba(6, 71, 212, 0.14); }
[${HOVERED}] { outline: 2px dashed #0647d4 !important; outline-offset: 2px !important; cursor: pointer !important; }
[${SELECTED}] { outline: 3px solid #0647d4 !important; outline-offset: 2px !important; background-color: rgba(6, 71, 212, 0.08) !important; }
[${SELECTING}] :is(${EMBEDDED}) { pointer-events: none !important; }`;
(document.head ?? document.documentElement).appendChild(style);

  const editable = (node: Node | null | undefined): node is Text =>
    node instanceof Text && /\S/.test(node.data) && document.body.contains(node) && !node.parentElement?.closest(SKIPPED) && !node.parentElement?.isContentEditable;
  const inOpen = (target: EventTarget | null) => open !== null && target instanceof Node && open.span.contains(target);
  const dirty = () => open !== null && (open.span.textContent ?? "") !== open.history[0];
  /** Tells the viewer page what its Undo and Redo would do here, when that changed. */
  function report(): void {
    const state = { open: open !== null, dirty: dirty(), undo: open !== null && open.at > 0, redo: open !== null && open.at < open.history.length - 1 };
    const said = JSON.stringify(state);
    if (said === reported) return;
    reported = said;
    post("edit.state", state);
  }

  /** Whether the server reads `element` as a part of the page's body: in the body as HTML, or an svg or math element itself. */
  const isPart = (element: Element) =>
    element !== document.body && document.body.contains(element) && !element.parentElement?.closest(SKIPPED) &&
    (element.namespaceURI === HTML || element.parentElement?.namespaceURI === HTML);

  /** The part a person selects from `element`: the svg or math around it, a cell's row, or the nearest part that can go. */
  function partFrom(element: Element | null): Selection | null {
    let at = element;
    while (at && at.namespaceURI !== HTML && at.parentElement?.namespaceURI !== HTML) at = at.parentElement;
    for (; at && at !== document.body; at = at.parentElement) {
      if (!isPart(at)) continue;
      if (isCell(at) && at.parentElement?.localName === "tr") return { target: "row", element: at.parentElement, cell: at };
      if (at.localName === "tr") return { target: "row", element: at, cell: null };
      if (!NOT_DELETABLE.includes(at.localName)) return { target: "element", element: at, cell: null };
    }
    return null;
  }

  /** The element a delete of `chosen` describes to the server: the element, the row, or the column's cell. */
  const described = (chosen: Selection) => (chosen.target === "column" && chosen.cell ? chosen.cell : chosen.element);

  /** What a part's text is to the server: its shown text, whitespace collapsed; none for an element whose content it never shows. */
  function shownText(element: Element): string {
    if (element.matches(SKIPPED)) return "";
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let text = "";
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (!node.parentElement?.closest(SKIPPED)) text += (node as Text).data;
    return collapsed(text);
  }

  /** A part's shown text with the text of each block inside it kept apart by a space, as the server names it. */
  function spacedText(element: Element): string {
    if (element.matches(SKIPPED)) return "";
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let text = "";
    let last: Element | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest(SKIPPED)) continue;
      const nearest = node.parentElement?.closest(BLOCKS);
      const block = nearest && element.contains(nearest) ? nearest : element;
      text += `${last && block !== last ? " " : ""}${(node as Text).data}`;
      last = block;
    }
    return collapsed(text);
  }

  /** The element a point is on in select mode: an embedded document's element when the point is on one, which otherwise takes the click. */
  function pointedAt(event: MouseEvent): Element | null {
    const { clientX: x, clientY: y } = event;
    const embedded = [...document.body.querySelectorAll(EMBEDDED)].reverse().find((element) => {
      const box = element.getBoundingClientRect();
      return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
    });
    return embedded ?? (event.target instanceof Element ? event.target : null);
  }

  /** The ends of the texts shown just before and just after each of `parts`, from one walk through the page. */
  function neighbours(parts: Element[]): Map<Element, [string, string]> {
    const near = new Map<Element, [string, string]>();
    const wanted = new Set(parts);
    const waiting: Element[] = [];
    let last = "";
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node instanceof Element) {
        if (!wanted.has(node)) continue;
        near.set(node, [last.slice(-EDIT_CONTEXT), ""]);
        waiting.push(node);
        continue;
      }
      const data = (node as Text).data;
      if (!/\S/.test(data) || node.parentElement?.closest(SKIPPED)) continue;
      for (let index = waiting.length - 1; index >= 0; index--) {
        if (waiting[index].contains(node)) continue;
        (near.get(waiting[index]) as [string, string])[1] = data.slice(0, EDIT_CONTEXT);
        waiting.splice(index, 1);
      }
      last = data;
    }
    return near;
  }

  /** What the viewer page sends the server for a delete: the part's tag, text digest and neighbours, and its place among its copies. */
  async function describe(chosen: Selection): Promise<Record<string, unknown> | null> {
    const element = described(chosen);
    const tag = element.localName;
    const text = shownText(element);
    const copies = [...document.body.getElementsByTagName(tag)].filter((candidate) => isPart(candidate) && shownText(candidate) === text);
    const near = neighbours(copies);
    const [preceding, following] = near.get(element) ?? ["", ""];
    let count = 0;
    let occurrence = 0;
    for (const copy of copies) {
      const [before, after] = near.get(copy) ?? ["", ""];
      if (before !== preceding || after !== following) continue;
      count++;
      if (copy === element) occurrence = count;
    }
    const fields = { delete: chosen.target, tag, digest: await sha256Hex(text), preceding, following, occurrence, count };
    if (chosen.target !== "column" || !chosen.cell) return fields;
    const place = placeOf(chosen.cell);
    return place ? { ...fields, column: place.column + 1, rows: tableOf(place.table).rows.length } : null;
  }

  /** The elements a selection outlines: the element, a row's cells, or a column's. */
  function outlined(chosen: Selection): Element[] {
    if (chosen.target === "element") return [chosen.element];
    if (chosen.target === "row") return [chosen.element, ...childrenNamed(chosen.element, "td", "th")];
    return chosen.cell ? columnParts(chosen.cell).filter(isCell) : [];
  }

  function mark(attribute: string, elements: Element[]): void {
    for (const element of document.querySelectorAll(`[${attribute}]`)) element.removeAttribute(attribute);
    for (const element of elements) element.setAttribute(attribute, "");
  }

  /** The line the viewer page shows for a selection, such as "Table “Totals”" or "Column 2". */
  function labelOf(chosen: Selection): string {
    const place = chosen.cell ? placeOf(chosen.cell) : null;
    if (chosen.target === "column") return place ? `Column ${place.column + 1}` : "Column";
    if (chosen.target === "row") {
      const table = chosen.element.closest("table");
      return table ? `Row ${tableOf(table).rows.indexOf(chosen.element) + 1}` : "Row";
    }
    const { element } = chosen;
    const name = partName(element.localName);
    const caption = element.localName === "table" ? childrenNamed(element, "caption")[0] : undefined;
    const firstRow = element.localName === "table" ? tableOf(element).rows[0] : undefined;
    const words =
      element.localName === "img"
        ? collapsed(element.getAttribute("alt") ?? "")
        : caption
          ? spacedText(caption)
          : firstRow
            ? childrenNamed(firstRow, "td", "th").map(spacedText).filter(Boolean).join(" · ")
            : spacedText(element);
    const label = `${name[0].toUpperCase()}${name.slice(1)}`;
    return words ? `${label} “${clip(words, MAX_LABEL)}”` : label;
  }

  /** The part around a selection: an element's nearest part, or a row's or a column's table. */
  const widerOf = ({ target, element }: Selection) => partFrom(target === "element" ? element.parentElement : element.closest("table"));

  function select(chosen: Selection | null): void {
    selection = chosen;
    mark(SELECTED, chosen ? outlined(chosen) : []);
    if (!chosen) return post("edit.selected", { label: null });
    post("edit.selected", { label: labelOf(chosen), column: chosen.cell !== null && chosen.target === "row", row: chosen.target === "column", wider: widerOf(chosen) !== null });
  }

  function hoverPart(element: Element | null): void {
    if (element === hoveredPart) return;
    hoveredPart = element;
    mark(HOVERED, element ? [element] : []);
  }

  /** Changes the selection as the viewer page asks: to the cell's column or row, to the part around it, or to none. */
  function reselect(to: unknown): void {
    if (!selection || deleting.size > 0) return;
    const { target, element, cell } = selection;
    if (to === "none") return select(null);
    if (to === "column" && cell && target === "row") return select({ target: "column", element, cell });
    if (to === "row" && cell && target === "column") return select({ target: "row", element: cell.parentElement as Element, cell });
    const wider = to === "wider" ? widerOf(selection) : null;
    if (wider) select(wider);
  }

  /** Hands the selection to the viewer page to delete; the page loses it only once the viewer page has saved that. */
  async function remove(): Promise<void> {
    const chosen = selection;
    if (!chosen || holding || deleting.size > 0) return;
    const handle = `d${++counter}`;
    deleting.set(handle, chosen);
    const fields = await describe(chosen).catch(() => null);
    if (!fields || !fitsMessage(message("edit.remove", { handle, ...fields }))) {
      deleting.delete(handle);
      return post("edit.notice", { code: "cant_delete" });
    }
    post("edit.remove", { handle, ...fields });
  }

  /** Takes a delete's parts out of the page, keeping where each was. */
  function takeOut(chosen: Selection): Removal {
    const parts = chosen.target === "column" && chosen.cell ? columnParts(chosen.cell) : [chosen.element];
    const removal = parts.map((node) => ({ node, parent: node.parentNode as Node, next: node.nextSibling }));
    mark(SELECTED, []);
    for (const { node } of removal) node.remove();
    return removal;
  }

  /** Puts a delete's parts back, or takes them out again, for an undo or a redo; false when the page around them changed. */
  function restore(removal: Removal, present: boolean): boolean {
    if (!present) {
      if (removal.some(({ node }) => !node.isConnected)) return false;
      for (const { node } of removal) node.remove();
      return true;
    }
    for (const { node, parent, next } of [...removal].reverse()) {
      if (!parent.isConnected || node.isConnected || (next !== null && next.parentNode !== parent)) return false;
      parent.insertBefore(node, next);
    }
    return true;
  }

  /** The text under a point, and where in it, when the point is on its characters rather than beside them. */
  function textAt(x: number, y: number): { node: Text; offset: number } | null {
    const caret = document.caretPositionFromPoint?.(x, y);
    const range = caret ? null : document.caretRangeFromPoint?.(x, y);
    const node = caret ? caret.offsetNode : range?.startContainer;
    if (!editable(node)) return null;
    const whole = document.createRange();
    whole.selectNodeContents(node);
    const on = [...whole.getClientRects()].some((box) => x >= box.left - 2 && x <= box.right + 2 && y >= box.top - 2 && y <= box.bottom + 2);
    return on ? { node, offset: caret ? caret.offset : (range?.startOffset ?? 0) } : null;
  }

  /**
   * Where the node is, as if it still held `text`: the ends of the texts shown either side of it, and which of the page's
   * texts with the same text and the same neighbours it is, of how many. A text only of whitespace is not one of them.
   */
  function position(node: Text, text: string): { preceding: string; following: string; occurrence: number; count: number } {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (candidate) =>
        candidate instanceof Element ? (candidate.matches(SKIPPED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT
    });
    const texts: string[] = [];
    let mine = -1;
    for (let candidate = walker.nextNode(); candidate; candidate = walker.nextNode()) {
      const data = candidate === node ? text : (candidate as Text).data;
      if (!/\S/.test(data)) continue;
      if (candidate === node) mine = texts.length;
      texts.push(data);
    }
    const around = (index: number) => [(texts[index - 1] ?? "").slice(-EDIT_CONTEXT), (texts[index + 1] ?? "").slice(0, EDIT_CONTEXT)];
    const [preceding, following] = around(mine);
    let count = 0;
    let occurrence = 0;
    texts.forEach((data, index) => {
      const [before, after] = around(index);
      if (data !== text || before !== preceding || after !== following) return;
      count++;
      if (index === mine) occurrence = count;
    });
    return { preceding, following, occurrence, count };
  }

  function hover(node: Text | null): void {
    if (node === hovered) return;
    hovered = node;
    const registry = (CSS as { highlights?: Map<string, unknown> }).highlights;
    if (!registry || typeof Highlight !== "function") return;
    if (!node) {
      registry.delete(HOVER);
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    registry.set(HOVER, new Highlight(range));
  }

  function begin(node: Text, offset: number): void {
    if (node.data.length > MAX_EDIT_TEXT) return post("edit.notice", { code: "too_long" });
    const span = document.createElement("span");
    span.setAttribute(ATTRIBUTE, "");
    try {
      span.contentEditable = "plaintext-only";
    } catch {
      span.contentEditable = "true";
    }
    node.before(span);
    span.append(node);
    open = { node, span, handle: `t${++counter}`, history: [node.data], at: 0, typedAt: 0 };
    hover(null);
    span.focus();
    getSelection()?.collapse(node, Math.min(offset, node.data.length));
    report();
  }

  /** Puts the open text back as a single text node holding `text`, and closes it. */
  function close(text: string): Open | null {
    const closing = open;
    if (!closing) return null;
    closing.span.replaceWith(closing.node);
    closing.node.data = text;
    open = null;
    report();
    return closing;
  }

  const cancel = () => close(open?.history[0] ?? "");

  function commit(): void {
    if (!open) return;
    const original = open.history[0];
    const text = open.span.textContent ?? "";
    const closed = close(text);
    if (!closed || text === original) return;
    const fields = { handle: closed.handle, text: original, replace_with: text, ...position(closed.node, original) };
    if (text.length > MAX_EDIT_TEXT || !fitsMessage(message("edit.commit", fields))) {
      closed.node.data = original;
      return post("edit.notice", { code: "too_long" });
    }
    handles.set(closed.handle, closed.node);
    unsaved.set(closed.node, original);
    post("edit.commit", fields);
  }

  /** Puts the open text at a step of its typing, the caret where that step's change ends. */
  function show(text: string): void {
    if (!open) return;
    const before = open.span.textContent ?? "";
    open.span.replaceChildren(open.node);
    open.node.data = text;
    let same = 0;
    while (same < Math.min(before.length, text.length) && before[before.length - 1 - same] === text[text.length - 1 - same]) same++;
    getSelection()?.collapse(open.node, text.length - same);
  }

  /** Undo or redo in the open text's typing; with none left there, the viewer page undoes or redoes a saved edit. */
  function step(direction: EditStep): void {
    if (open) {
      const target = open.at + (direction === "undo" ? -1 : 1);
      if (target >= 0 && target < open.history.length) {
        show(open.history[target]);
        open.at = target;
        open.typedAt = 0;
        return report();
      }
      if (dirty()) return;
      cancel();
    }
    post("edit.history", { step: direction });
  }

  window.addEventListener(
    "mousedown",
    (event) => {
      if (inOpen(event.target)) return event.stopPropagation();
      event.preventDefault();
      event.stopPropagation();
      if (event.button !== 0) return;
      if (selecting) {
        if (!holding && deleting.size === 0) select(partFrom(pointedAt(event)));
        return;
      }
      commit();
      const hit = holding ? null : textAt(event.clientX, event.clientY);
      // A text whose save is on its way stays shut until the viewer page answers for it.
      if (hit && !unsaved.has(hit.node)) begin(hit.node, hit.offset);
    },
    true
  );
  for (const type of ["click", "dblclick", "auxclick", "submit", "drop"]) {
    window.addEventListener(
      type,
      (event) => {
        event.stopPropagation();
        if (type !== "dblclick" || !inOpen(event.target)) event.preventDefault();
      },
      true
    );
  }
  for (const type of ["pointerdown", "pointerup", "mouseup"]) window.addEventListener(type, (event) => event.stopPropagation(), true);
  for (const type of ["keyup", "keypress"]) {
    window.addEventListener(
      type,
      (event) => {
        if (open) event.stopPropagation();
      },
      true
    );
  }
  window.addEventListener(
    "keydown",
    (event) => {
      const asked = historyStep(event);
      if (asked) {
        event.preventDefault();
        event.stopPropagation();
        return step(asked);
      }
      if (selecting && selection) {
        if (event.key === "Delete" || event.key === "Backspace" || event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Escape") select(null);
          else void remove();
        }
        return;
      }
      if (!open) return;
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      } else if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        commit();
      }
    },
    true
  );
  window.addEventListener(
    "beforeinput",
    (event) => {
      if (!inOpen(event.target)) return;
      if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
        event.preventDefault();
        return step(event.inputType === "historyUndo" ? "undo" : "redo");
      }
      if (!BLOCKED.test(event.inputType)) return;
      event.preventDefault();
      if (event.inputType === "insertParagraph" || event.inputType === "insertLineBreak") commit();
    },
    true
  );
  document.addEventListener(
    "paste",
    (event) => {
      if (!inOpen(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      const text = (event.clipboardData?.getData("text/plain") ?? "").replace(/\s+/g, " ");
      if (text) document.execCommand("insertText", false, text);
    },
    true
  );
  window.addEventListener(
    "input",
    (event) => {
      if (!open || !inOpen(event.target)) return;
      const text = open.span.textContent ?? "";
      const now = Date.now();
      open.history.length = open.at + 1;
      if (open.at > 0 && now - open.typedAt < TYPING_MS) {
        open.history[open.at] = text;
      } else {
        open.history.push(text);
        open.at++;
      }
      if (open.history.length > MAX_HISTORY) {
        open.history.splice(1, 1);
        open.at--;
      }
      open.typedAt = now;
      report();
    },
    true
  );
  window.addEventListener(
    "mousemove",
    (event) => {
      cancelAnimationFrame(hoverFrame);
      hoverFrame = requestAnimationFrame(() => {
        if (selecting) {
          const part = holding ? null : partFrom(pointedAt(event));
          return hoverPart(part && part.element !== selection?.element ? part.element : null);
        }
        const hit = holding ? null : textAt(event.clientX, event.clientY);
        hover(hit && hit.node !== open?.node ? hit.node : null);
      });
    },
    true
  );

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.origin !== app) return;
    const received = readMessage(event.data);
    if (!received) return;
    const { kind, data } = received;
    const handle = typeof data.handle === "string" && EDIT_HANDLE.test(data.handle) ? data.handle : null;
    const node = handle ? handles.get(handle) : undefined;
    if (kind === "edit.hello") post("edit.ready");
    if (kind === "edit.step" && isEditStep(data.step)) step(data.step);
    if (kind === "edit.hold") holding = data.on === true;
    if (kind === "edit.mode") {
      commit();
      hover(null);
      hoverPart(null);
      select(null);
      selecting = data.select === true;
      document.documentElement.toggleAttribute(SELECTING, selecting);
    }
    if (kind === "edit.select") reselect(data.to);
    if (kind === "edit.delete") void remove();
    const chosen = handle ? deleting.get(handle) : undefined;
    if (kind === "edit.removed" && handle && chosen) {
      deleting.delete(handle);
      removals.set(handle, takeOut(chosen));
      selection = null;
      post("edit.selected", { label: null });
    }
    if (kind === "edit.refused" && handle) deleting.delete(handle);
    if (kind === "edit.flush") {
      commit();
      post("edit.flushed");
    }
    if (kind === "edit.saved" && node) {
      unsaved.delete(node);
      // The server may have saved what was typed a little differently, such as a no-break space as a space.
      if (typeof data.text === "string" && open?.node !== node) node.data = data.text;
    }
    if (kind === "edit.refused" && handle && node) {
      const original = unsaved.get(node);
      if (original !== undefined) node.data = original;
      unsaved.delete(node);
      handles.delete(handle);
    }
    const removal = handle ? removals.get(handle) : undefined;
    if (kind === "edit.apply" && typeof data.present === "boolean" && (!removal || !restore(removal, data.present))) post("edit.lost");
    if (kind === "edit.apply" && handle && typeof data.text === "string") {
      if (open?.node === node) cancel();
      if (!node || !document.body.contains(node)) return post("edit.lost");
      node.data = data.text;
    }
  });

  post("edit.ready");
}

const app = (document.currentScript as HTMLScriptElement | null)?.dataset.app;
// Opened as a full page there is no viewer to save through.
if (app && window.parent !== window) start(app);
