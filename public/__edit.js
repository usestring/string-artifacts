// Built from src/browser/edit_frame.ts by `bun run build:browser`; edit that file, not this one.
(() => {
  // src/browser/messages.ts
  var PREFIX = "string-artifacts.";
  var MAX_MESSAGE = 16 * 1024;
  var MAX_STATE_MESSAGE = 64 * 1024;
  var MAX_DOCUMENT_BYTES = 16 * 1024;
  function readMessage(data, max = MAX_MESSAGE) {
    if (typeof data !== "object" || data === null || Array.isArray(data))
      return null;
    const fields = data;
    if (typeof fields.type !== "string" || !fields.type.startsWith(PREFIX))
      return null;
    try {
      if (JSON.stringify(fields).length > max)
        return null;
    } catch {
      return null;
    }
    return { kind: fields.type.slice(PREFIX.length), data: fields };
  }
  function message(kind, fields = {}) {
    return { ...fields, type: `${PREFIX}${kind}` };
  }
  var fitsMessage = (data) => JSON.stringify(data).length <= MAX_MESSAGE;
  var MAX_EDIT_TEXT = 3000;
  var EDIT_CONTEXT = 200;
  var EDIT_HANDLE = /^[td]\d{1,9}$/;
  var EDIT_STEPS = ["undo", "redo"];
  var HIDDEN_TEXT = ["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext", "template"];
  var isEditStep = (value) => EDIT_STEPS.includes(value);
  function historyStep(event) {
    const key = event.key.toLowerCase();
    if (!(event.metaKey || event.ctrlKey) || event.altKey || key !== "z" && key !== "y")
      return null;
    return key === "y" || event.shiftKey ? "redo" : "undo";
  }

  // src/crypto_helpers.ts
  var encoder = new TextEncoder;
  var hex = (bytes) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  async function sha256Hex(value) {
    return hex(await crypto.subtle.digest("SHA-256", typeof value === "string" ? encoder.encode(value) : value));
  }

  // src/browser/page_parts.ts
  var NOT_DELETABLE = [
    "html",
    "head",
    "body",
    "thead",
    "tbody",
    "tfoot",
    "colgroup",
    "col",
    "script",
    "style",
    "title",
    "noembed",
    "noframes",
    "noscript",
    "plaintext",
    "template",
    "link",
    "meta",
    "base",
    "param",
    "source",
    "track"
  ];
  var PART_NAMES = {
    p: "paragraph",
    h1: "heading",
    h2: "heading",
    h3: "heading",
    h4: "heading",
    h5: "heading",
    h6: "heading",
    ul: "list",
    ol: "list",
    dl: "list",
    li: "list item",
    dt: "term",
    dd: "description",
    img: "image",
    picture: "image",
    svg: "image",
    figure: "figure",
    figcaption: "caption",
    caption: "caption",
    table: "table",
    tr: "row",
    blockquote: "quote",
    pre: "code block",
    code: "code",
    section: "section",
    article: "article",
    aside: "aside",
    nav: "menu",
    header: "header",
    footer: "footer",
    form: "form",
    iframe: "frame",
    video: "video",
    audio: "audio",
    canvas: "canvas",
    hr: "line",
    a: "link",
    button: "button",
    details: "details",
    summary: "summary",
    label: "label",
    input: "field",
    select: "field",
    textarea: "field"
  };
  var BLOCK_TAGS = [
    "address",
    "article",
    "aside",
    "blockquote",
    "caption",
    "dd",
    "details",
    "dialog",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hgroup",
    "hr",
    "li",
    "main",
    "nav",
    "ol",
    "p",
    "pre",
    "section",
    "summary",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "ul"
  ];
  var partName = (tag) => PART_NAMES[tag] ?? "block";
  var collapsed = (text) => text.replace(/\s+/g, " ").trim();
  var clip = (text, max) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
  function tableGrid(sections) {
    const grid = [];
    for (const rows of sections) {
      const first = grid.length;
      const last = first + rows.length - 1;
      for (const _ of rows)
        grid.push([]);
      rows.forEach((cells, index) => {
        const row = first + index;
        let column = 0;
        cells.forEach(({ colspan, rowspan }, cell) => {
          while (grid[row][column])
            column++;
          const through = rowspan === 0 ? last : Math.min(row + rowspan - 1, last);
          for (let below = row;below <= through; below++)
            for (let at = column;at < column + colspan; at++)
              grid[below][at] ??= [row, cell];
          column += colspan;
        });
      });
    }
    return grid;
  }
  var columnOf = (grid, row, cell) => grid[row]?.findIndex((slot) => slot?.[0] === row && slot[1] === cell) ?? -1;

  // src/browser/edit_frame.ts
  var SKIPPED = HIDDEN_TEXT.join(", ");
  var BLOCKS = BLOCK_TAGS.join(", ");
  var EMBEDDED = "iframe, embed, object";
  var SELECTING = "data-string-artifacts-selecting";
  var ATTRIBUTE = "data-string-artifacts-edit";
  var HOVER = "string-artifacts-edit";
  var HOVERED = "data-string-artifacts-hovered";
  var SELECTED = "data-string-artifacts-selected";
  var HTML = "http://www.w3.org/1999/xhtml";
  var MAX_LABEL = 40;
  var MAX_HISTORY = 200;
  var TYPING_MS = 600;
  var BLOCKED = /^(insertParagraph|insertLineBreak|insertFromDrop|insertLink|insertOrderedList|insertUnorderedList|insertHorizontalRule|format)/;
  var isCell = (element) => element?.localName === "td" || element?.localName === "th";
  var childrenNamed = (element, ...names) => [...element.children].filter((child) => names.includes(child.localName));
  function tableOf(table) {
    const sections = childrenNamed(table, "thead", "tbody", "tfoot").map((section) => childrenNamed(section, "tr"));
    const cells = (row) => childrenNamed(row, "td", "th");
    const grid = tableGrid(sections.map((rows) => rows.map((row) => cells(row).map((cell) => ({ colspan: cell.colSpan, rowspan: cell.rowSpan })))));
    return { rows: sections.flat(), cells, grid };
  }
  function placeOf(cell) {
    const table = cell.closest("table");
    const parent = cell.parentElement;
    if (!table || !parent)
      return null;
    const { rows, cells, grid } = tableOf(table);
    const row = rows.indexOf(parent);
    const column = columnOf(grid, row, cells(parent).indexOf(cell));
    return row === -1 || column === -1 ? null : { table, row, column };
  }
  function columnParts(cell) {
    const place = placeOf(cell);
    if (!place)
      return [];
    const { rows, cells, grid } = tableOf(place.table);
    const parts = new Set(grid.flatMap((slots) => slots[place.column] ? [cells(rows[slots[place.column][0]])[slots[place.column][1]]] : []));
    let position = 0;
    for (const colgroup of childrenNamed(place.table, "colgroup")) {
      const cols = childrenNamed(colgroup, "col");
      for (const col of cols) {
        if (position === place.column && col.span === 1)
          parts.add(cols.length === 1 ? colgroup : col);
        position += col.span;
      }
      if (cols.length === 0)
        position += colgroup.span;
    }
    return [...parts].sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  }
  function start(app) {
    const post = (kind, fields = {}) => window.parent.postMessage(message(kind, fields), app);
    const handles = new Map;
    const unsaved = new Map;
    let open = null;
    let counter = 0;
    let holding = false;
    let hovered = null;
    let hoverFrame = 0;
    let reported = "";
    let selecting = false;
    let selection = null;
    let hoveredPart = null;
    const deleting = new Map;
    const removals = new Map;
    const style = document.createElement("style");
    style.textContent = `[${ATTRIBUTE}] { outline: 2px solid #0647d4; outline-offset: 2px; border-radius: 2px; }
::highlight(${HOVER}) { background-color: rgba(6, 71, 212, 0.14); }
[${HOVERED}] { outline: 2px dashed #0647d4 !important; outline-offset: 2px !important; cursor: pointer !important; }
[${SELECTED}] { outline: 3px solid #0647d4 !important; outline-offset: 2px !important; background-color: rgba(6, 71, 212, 0.08) !important; }
[${SELECTING}] :is(${EMBEDDED}) { pointer-events: none !important; }`;
    (document.head ?? document.documentElement).appendChild(style);
    const editable = (node) => node instanceof Text && /\S/.test(node.data) && document.body.contains(node) && !node.parentElement?.closest(SKIPPED) && !node.parentElement?.isContentEditable;
    const inOpen = (target) => open !== null && target instanceof Node && open.span.contains(target);
    const dirty = () => open !== null && (open.span.textContent ?? "") !== open.history[0];
    function report() {
      const state = { open: open !== null, dirty: dirty(), undo: open !== null && open.at > 0, redo: open !== null && open.at < open.history.length - 1 };
      const said = JSON.stringify(state);
      if (said === reported)
        return;
      reported = said;
      post("edit.state", state);
    }
    const isPart = (element) => element !== document.body && document.body.contains(element) && !element.parentElement?.closest(SKIPPED) && (element.namespaceURI === HTML || element.parentElement?.namespaceURI === HTML);
    function partFrom(element) {
      let at = element;
      while (at && at.namespaceURI !== HTML && at.parentElement?.namespaceURI !== HTML)
        at = at.parentElement;
      for (;at && at !== document.body; at = at.parentElement) {
        if (!isPart(at))
          continue;
        if (isCell(at) && at.parentElement?.localName === "tr")
          return { target: "row", element: at.parentElement, cell: at };
        if (at.localName === "tr")
          return { target: "row", element: at, cell: null };
        if (!NOT_DELETABLE.includes(at.localName))
          return { target: "element", element: at, cell: null };
      }
      return null;
    }
    const described = (chosen) => chosen.target === "column" && chosen.cell ? chosen.cell : chosen.element;
    function shownText(element) {
      if (element.matches(SKIPPED))
        return "";
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let text = "";
      for (let node = walker.nextNode();node; node = walker.nextNode())
        if (!node.parentElement?.closest(SKIPPED))
          text += node.data;
      return collapsed(text);
    }
    function spacedText(element) {
      if (element.matches(SKIPPED))
        return "";
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let text = "";
      let last = null;
      for (let node = walker.nextNode();node; node = walker.nextNode()) {
        if (node.parentElement?.closest(SKIPPED))
          continue;
        const nearest = node.parentElement?.closest(BLOCKS);
        const block = nearest && element.contains(nearest) ? nearest : element;
        text += `${last && block !== last ? " " : ""}${node.data}`;
        last = block;
      }
      return collapsed(text);
    }
    function pointedAt(event) {
      const { clientX: x, clientY: y } = event;
      const embedded = [...document.body.querySelectorAll(EMBEDDED)].reverse().find((element) => {
        const box = element.getBoundingClientRect();
        return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
      });
      return embedded ?? (event.target instanceof Element ? event.target : null);
    }
    function neighbours(parts) {
      const near = new Map;
      const wanted = new Set(parts);
      const waiting = [];
      let last = "";
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode();node; node = walker.nextNode()) {
        if (node instanceof Element) {
          if (!wanted.has(node))
            continue;
          near.set(node, [last.slice(-EDIT_CONTEXT), ""]);
          waiting.push(node);
          continue;
        }
        const data = node.data;
        if (!/\S/.test(data) || node.parentElement?.closest(SKIPPED))
          continue;
        for (let index = waiting.length - 1;index >= 0; index--) {
          if (waiting[index].contains(node))
            continue;
          near.get(waiting[index])[1] = data.slice(0, EDIT_CONTEXT);
          waiting.splice(index, 1);
        }
        last = data;
      }
      return near;
    }
    async function describe(chosen) {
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
        if (before !== preceding || after !== following)
          continue;
        count++;
        if (copy === element)
          occurrence = count;
      }
      const fields = { delete: chosen.target, tag, digest: await sha256Hex(text), preceding, following, occurrence, count };
      if (chosen.target !== "column" || !chosen.cell)
        return fields;
      const place = placeOf(chosen.cell);
      return place ? { ...fields, column: place.column + 1, rows: tableOf(place.table).rows.length } : null;
    }
    function outlined(chosen) {
      if (chosen.target === "element")
        return [chosen.element];
      if (chosen.target === "row")
        return [chosen.element, ...childrenNamed(chosen.element, "td", "th")];
      return chosen.cell ? columnParts(chosen.cell).filter(isCell) : [];
    }
    function mark(attribute, elements) {
      for (const element of document.querySelectorAll(`[${attribute}]`))
        element.removeAttribute(attribute);
      for (const element of elements)
        element.setAttribute(attribute, "");
    }
    function labelOf(chosen) {
      const place = chosen.cell ? placeOf(chosen.cell) : null;
      if (chosen.target === "column")
        return place ? `Column ${place.column + 1}` : "Column";
      if (chosen.target === "row") {
        const table = chosen.element.closest("table");
        return table ? `Row ${tableOf(table).rows.indexOf(chosen.element) + 1}` : "Row";
      }
      const { element } = chosen;
      const name = partName(element.localName);
      const caption = element.localName === "table" ? childrenNamed(element, "caption")[0] : undefined;
      const firstRow = element.localName === "table" ? tableOf(element).rows[0] : undefined;
      const words = element.localName === "img" ? collapsed(element.getAttribute("alt") ?? "") : caption ? spacedText(caption) : firstRow ? childrenNamed(firstRow, "td", "th").map(spacedText).filter(Boolean).join(" · ") : spacedText(element);
      const label = `${name[0].toUpperCase()}${name.slice(1)}`;
      return words ? `${label} “${clip(words, MAX_LABEL)}”` : label;
    }
    const widerOf = ({ target, element }) => partFrom(target === "element" ? element.parentElement : element.closest("table"));
    function select(chosen) {
      selection = chosen;
      mark(SELECTED, chosen ? outlined(chosen) : []);
      if (!chosen)
        return post("edit.selected", { label: null });
      post("edit.selected", { label: labelOf(chosen), column: chosen.cell !== null && chosen.target === "row", row: chosen.target === "column", wider: widerOf(chosen) !== null });
    }
    function hoverPart(element) {
      if (element === hoveredPart)
        return;
      hoveredPart = element;
      mark(HOVERED, element ? [element] : []);
    }
    function reselect(to) {
      if (!selection || deleting.size > 0)
        return;
      const { target, element, cell } = selection;
      if (to === "none")
        return select(null);
      if (to === "column" && cell && target === "row")
        return select({ target: "column", element, cell });
      if (to === "row" && cell && target === "column")
        return select({ target: "row", element: cell.parentElement, cell });
      const wider = to === "wider" ? widerOf(selection) : null;
      if (wider)
        select(wider);
    }
    async function remove() {
      const chosen = selection;
      if (!chosen || holding || deleting.size > 0)
        return;
      const handle = `d${++counter}`;
      deleting.set(handle, chosen);
      const fields = await describe(chosen).catch(() => null);
      if (!fields || !fitsMessage(message("edit.remove", { handle, ...fields }))) {
        deleting.delete(handle);
        return post("edit.notice", { code: "cant_delete" });
      }
      post("edit.remove", { handle, ...fields });
    }
    function takeOut(chosen) {
      const parts = chosen.target === "column" && chosen.cell ? columnParts(chosen.cell) : [chosen.element];
      const removal = parts.map((node) => ({ node, parent: node.parentNode, next: node.nextSibling }));
      mark(SELECTED, []);
      for (const { node } of removal)
        node.remove();
      return removal;
    }
    function restore(removal, present) {
      if (!present) {
        if (removal.some(({ node }) => !node.isConnected))
          return false;
        for (const { node } of removal)
          node.remove();
        return true;
      }
      for (const { node, parent, next } of [...removal].reverse()) {
        if (!parent.isConnected || node.isConnected || next !== null && next.parentNode !== parent)
          return false;
        parent.insertBefore(node, next);
      }
      return true;
    }
    function textAt(x, y) {
      const caret = document.caretPositionFromPoint?.(x, y);
      const range = caret ? null : document.caretRangeFromPoint?.(x, y);
      const node = caret ? caret.offsetNode : range?.startContainer;
      if (!editable(node))
        return null;
      const whole = document.createRange();
      whole.selectNodeContents(node);
      const on = [...whole.getClientRects()].some((box) => x >= box.left - 2 && x <= box.right + 2 && y >= box.top - 2 && y <= box.bottom + 2);
      return on ? { node, offset: caret ? caret.offset : range?.startOffset ?? 0 } : null;
    }
    function position(node, text) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: (candidate) => candidate instanceof Element ? candidate.matches(SKIPPED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT
      });
      const texts = [];
      let mine = -1;
      for (let candidate = walker.nextNode();candidate; candidate = walker.nextNode()) {
        const data = candidate === node ? text : candidate.data;
        if (!/\S/.test(data))
          continue;
        if (candidate === node)
          mine = texts.length;
        texts.push(data);
      }
      const around = (index) => [(texts[index - 1] ?? "").slice(-EDIT_CONTEXT), (texts[index + 1] ?? "").slice(0, EDIT_CONTEXT)];
      const [preceding, following] = around(mine);
      let count = 0;
      let occurrence = 0;
      texts.forEach((data, index) => {
        const [before, after] = around(index);
        if (data !== text || before !== preceding || after !== following)
          return;
        count++;
        if (index === mine)
          occurrence = count;
      });
      return { preceding, following, occurrence, count };
    }
    function hover(node) {
      if (node === hovered)
        return;
      hovered = node;
      const registry = CSS.highlights;
      if (!registry || typeof Highlight !== "function")
        return;
      if (!node) {
        registry.delete(HOVER);
        return;
      }
      const range = document.createRange();
      range.selectNodeContents(node);
      registry.set(HOVER, new Highlight(range));
    }
    function begin(node, offset) {
      if (node.data.length > MAX_EDIT_TEXT)
        return post("edit.notice", { code: "too_long" });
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
    function close(text) {
      const closing = open;
      if (!closing)
        return null;
      closing.span.replaceWith(closing.node);
      closing.node.data = text;
      open = null;
      report();
      return closing;
    }
    const cancel = () => close(open?.history[0] ?? "");
    function commit() {
      if (!open)
        return;
      const original = open.history[0];
      const text = open.span.textContent ?? "";
      const closed = close(text);
      if (!closed || text === original)
        return;
      const fields = { handle: closed.handle, text: original, replace_with: text, ...position(closed.node, original) };
      if (text.length > MAX_EDIT_TEXT || !fitsMessage(message("edit.commit", fields))) {
        closed.node.data = original;
        return post("edit.notice", { code: "too_long" });
      }
      handles.set(closed.handle, closed.node);
      unsaved.set(closed.node, original);
      post("edit.commit", fields);
    }
    function show(text) {
      if (!open)
        return;
      const before = open.span.textContent ?? "";
      open.span.replaceChildren(open.node);
      open.node.data = text;
      let same = 0;
      while (same < Math.min(before.length, text.length) && before[before.length - 1 - same] === text[text.length - 1 - same])
        same++;
      getSelection()?.collapse(open.node, text.length - same);
    }
    function step(direction) {
      if (open) {
        const target = open.at + (direction === "undo" ? -1 : 1);
        if (target >= 0 && target < open.history.length) {
          show(open.history[target]);
          open.at = target;
          open.typedAt = 0;
          return report();
        }
        if (dirty())
          return;
        cancel();
      }
      post("edit.history", { step: direction });
    }
    window.addEventListener("mousedown", (event) => {
      if (inOpen(event.target))
        return event.stopPropagation();
      event.preventDefault();
      event.stopPropagation();
      if (event.button !== 0)
        return;
      if (selecting) {
        if (!holding && deleting.size === 0)
          select(partFrom(pointedAt(event)));
        return;
      }
      commit();
      const hit = holding ? null : textAt(event.clientX, event.clientY);
      if (hit && !unsaved.has(hit.node))
        begin(hit.node, hit.offset);
    }, true);
    for (const type of ["click", "dblclick", "auxclick", "submit", "drop"]) {
      window.addEventListener(type, (event) => {
        event.stopPropagation();
        if (type !== "dblclick" || !inOpen(event.target))
          event.preventDefault();
      }, true);
    }
    for (const type of ["pointerdown", "pointerup", "mouseup"])
      window.addEventListener(type, (event) => event.stopPropagation(), true);
    for (const type of ["keyup", "keypress"]) {
      window.addEventListener(type, (event) => {
        if (open)
          event.stopPropagation();
      }, true);
    }
    window.addEventListener("keydown", (event) => {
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
          if (event.key === "Escape")
            select(null);
          else
            remove();
        }
        return;
      }
      if (!open)
        return;
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      } else if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        commit();
      }
    }, true);
    window.addEventListener("beforeinput", (event) => {
      if (!inOpen(event.target))
        return;
      if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
        event.preventDefault();
        return step(event.inputType === "historyUndo" ? "undo" : "redo");
      }
      if (!BLOCKED.test(event.inputType))
        return;
      event.preventDefault();
      if (event.inputType === "insertParagraph" || event.inputType === "insertLineBreak")
        commit();
    }, true);
    document.addEventListener("paste", (event) => {
      if (!inOpen(event.target))
        return;
      event.preventDefault();
      event.stopPropagation();
      const text = (event.clipboardData?.getData("text/plain") ?? "").replace(/\s+/g, " ");
      if (text)
        document.execCommand("insertText", false, text);
    }, true);
    window.addEventListener("input", (event) => {
      if (!open || !inOpen(event.target))
        return;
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
    }, true);
    window.addEventListener("mousemove", (event) => {
      cancelAnimationFrame(hoverFrame);
      hoverFrame = requestAnimationFrame(() => {
        if (selecting) {
          const part = holding ? null : partFrom(pointedAt(event));
          return hoverPart(part && part.element !== selection?.element ? part.element : null);
        }
        const hit = holding ? null : textAt(event.clientX, event.clientY);
        hover(hit && hit.node !== open?.node ? hit.node : null);
      });
    }, true);
    window.addEventListener("message", (event) => {
      if (event.source !== window.parent || event.origin !== app)
        return;
      const received = readMessage(event.data);
      if (!received)
        return;
      const { kind, data } = received;
      const handle = typeof data.handle === "string" && EDIT_HANDLE.test(data.handle) ? data.handle : null;
      const node = handle ? handles.get(handle) : undefined;
      if (kind === "edit.hello")
        post("edit.ready");
      if (kind === "edit.step" && isEditStep(data.step))
        step(data.step);
      if (kind === "edit.hold")
        holding = data.on === true;
      if (kind === "edit.mode") {
        commit();
        hover(null);
        hoverPart(null);
        select(null);
        selecting = data.select === true;
        document.documentElement.toggleAttribute(SELECTING, selecting);
      }
      if (kind === "edit.select")
        reselect(data.to);
      if (kind === "edit.delete")
        remove();
      const chosen = handle ? deleting.get(handle) : undefined;
      if (kind === "edit.removed" && handle && chosen) {
        deleting.delete(handle);
        removals.set(handle, takeOut(chosen));
        selection = null;
        post("edit.selected", { label: null });
      }
      if (kind === "edit.refused" && handle)
        deleting.delete(handle);
      if (kind === "edit.flush") {
        commit();
        post("edit.flushed");
      }
      if (kind === "edit.saved" && node) {
        unsaved.delete(node);
        if (typeof data.text === "string" && open?.node !== node)
          node.data = data.text;
      }
      if (kind === "edit.refused" && handle && node) {
        const original = unsaved.get(node);
        if (original !== undefined)
          node.data = original;
        unsaved.delete(node);
        handles.delete(handle);
      }
      const removal = handle ? removals.get(handle) : undefined;
      if (kind === "edit.apply" && typeof data.present === "boolean" && (!removal || !restore(removal, data.present)))
        post("edit.lost");
      if (kind === "edit.apply" && handle && typeof data.text === "string") {
        if (open?.node === node)
          cancel();
        if (!node || !document.body.contains(node))
          return post("edit.lost");
        node.data = data.text;
      }
    });
    post("edit.ready");
  }
  var app = document.currentScript?.dataset.app;
  if (app && window.parent !== window)
    start(app);
})();
