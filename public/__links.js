// Built from src/browser/frame_links.ts by `bun run build:browser`; edit that file, not this one.
(() => {
  // src/browser/page_parts.ts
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

  // src/browser/table_columns.ts
  function installTableColumns() {
    const MIN_WIDTH = 48;
    const tables = new Map;
    const host = document.createElement("string-artifacts-table-controls");
    host.style.cssText = "all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483646!important";
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
  .handle { position:fixed; width:12px; margin-left:-6px; cursor:col-resize; touch-action:none; pointer-events:auto; outline:none; }
  .handle::after { content:""; position:absolute; top:2px; bottom:2px; left:5px; width:2px; border-radius:2px; background:#8888; }
  .handle:hover::after, .handle:focus-visible::after, .handle[data-dragging]::after { background:#0647d4; width:3px; }
  @media print { .handle { display:none; } }
  `;
    shadow.append(style);
    document.documentElement.append(host);
    function geometry(table) {
      const sections = [...table.children].filter((part) => part instanceof HTMLTableSectionElement);
      const rows = sections.flatMap((section) => [...section.rows]);
      const grid = tableGrid(sections.map((section) => [...section.rows].map((row) => [...row.cells].map((cell) => ({ colspan: cell.colSpan, rowspan: cell.rowSpan })))));
      const count = Math.max(0, ...grid.map((row) => row.length));
      const rect = table.getBoundingClientRect();
      const css = getComputedStyle(table);
      const rtl = css.direction === "rtl";
      const spacing = css.borderCollapse === "separate" ? parseFloat(css.borderSpacing) : 0;
      const edges = [];
      const cells = rows.flatMap((row, r) => [...row.cells].map((cell, c) => {
        const start = columnOf(grid, r, c);
        const box = cell.getBoundingClientRect();
        edges[start] ??= rtl ? rect.right - box.right : box.left - rect.left;
        edges[start + cell.colSpan] ??= (rtl ? rect.right - box.left : box.right - rect.left) + spacing;
        return cell;
      }));
      for (let i = 0;i <= count; i++) {
        if (edges[i] !== undefined)
          continue;
        const start = i - 1;
        let end = i + 1;
        while (end < count && edges[end] === undefined)
          end++;
        edges[i] = edges[start] + (edges[end] - edges[start]) / (end - start);
      }
      return { rect, rtl, edges, spacing, cells, rows, widths: Array.from({ length: count }, (_, i) => edges[i + 1] - edges[i] - spacing) };
    }
    function freeze(table, measured) {
      const savedStyles = [table, ...measured.cells].map((element) => ({ element, style: element.getAttribute("style") }));
      const groups = [...table.children].filter((child) => child.localName === "colgroup").map((element) => ({ element, next: element.nextSibling }));
      const group = document.createElement("colgroup");
      const cols = measured.widths.map((width) => {
        const col = document.createElement("col");
        col.style.setProperty("width", `${width}px`, "important");
        group.append(col);
        return col;
      });
      for (const { element } of groups)
        element.remove();
      table.insertBefore(group, table.tHead ?? table.tBodies[0] ?? table.tFoot);
      for (const cell of measured.cells) {
        cell.style.setProperty("width", "auto", "important");
        cell.style.setProperty("min-width", "0", "important");
        cell.style.setProperty("max-width", "none", "important");
        cell.style.setProperty("overflow-wrap", "anywhere", "important");
      }
      table.style.setProperty("table-layout", "fixed", "important");
      table.style.setProperty("box-sizing", "border-box", "important");
      table.style.setProperty("min-width", "0", "important");
      table.style.setProperty("max-width", "none", "important");
      table.style.setProperty("width", `${measured.rect.width}px`, "important");
      return {
        cols,
        reset: () => {
          group.remove();
          for (const { element, next } of [...groups].reverse())
            table.insertBefore(element, next?.parentNode === table ? next : null);
          for (const { element, style } of savedStyles) {
            if (style === null)
              element.removeAttribute("style");
            else
              element.setAttribute("style", style);
          }
          schedule();
        }
      };
    }
    function resize(table, index) {
      const measured = geometry(table);
      const state = tables.get(table);
      if (!state || index >= measured.widths.length)
        return null;
      state.reset?.();
      const frozen = freeze(table, measured);
      state.reset = frozen.reset;
      const width = measured.widths[index];
      return (delta) => {
        const next = Math.max(MIN_WIDTH, width + delta * (measured.rtl ? -1 : 1));
        frozen.cols[index].style.setProperty("width", `${next}px`, "important");
        table.style.setProperty("width", `${measured.rect.width + next - width}px`, "important");
        schedule();
      };
    }
    function handleFor(table, index) {
      const handle = document.createElement("div");
      handle.className = "handle";
      handle.tabIndex = 0;
      handle.setAttribute("role", "separator");
      handle.setAttribute("aria-orientation", "vertical");
      handle.setAttribute("aria-label", `Resize column ${index + 1}`);
      handle.setAttribute("aria-valuemin", String(MIN_WIDTH));
      handle.title = "Drag to resize column. Arrow keys resize. Double-click or Home resets the table.";
      handle.addEventListener("pointerdown", (event) => {
        if (event.button !== 0)
          return;
        const change = resize(table, index);
        if (!change)
          return;
        event.preventDefault();
        handle.focus({ preventScroll: true });
        handle.setPointerCapture(event.pointerId);
        handle.dataset.dragging = "";
        const move = (next) => change(next.clientX - event.clientX);
        const stop = () => {
          delete handle.dataset.dragging;
          handle.removeEventListener("pointermove", move);
          handle.removeEventListener("lostpointercapture", stop);
        };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("lostpointercapture", stop);
      });
      const reset = () => {
        const state = tables.get(table);
        state?.reset?.();
        if (state)
          state.reset = undefined;
      };
      handle.addEventListener("dblclick", reset);
      handle.addEventListener("keydown", (event) => {
        if (event.key === "Home")
          reset();
        else if (event.key === "ArrowLeft" || event.key === "ArrowRight")
          resize(table, index)?.((event.key === "ArrowRight" ? 1 : -1) * (event.shiftKey ? 50 : 10));
        else
          return;
        event.preventDefault();
      });
      return handle;
    }
    let pending = false;
    function schedule() {
      if (pending)
        return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        for (const [table, state] of tables) {
          if (!table.isConnected) {
            state.layer.remove();
            observer.unobserve(table);
            tables.delete(table);
            continue;
          }
          const { rect, edges, spacing, rows, widths, rtl } = geometry(table);
          if (state.handles.length !== widths.length) {
            state.handles = widths.map((_, index) => handleFor(table, index));
            state.layer.replaceChildren(...state.handles);
          }
          const row = rows.find((row) => row.getBoundingClientRect().height > 0)?.getBoundingClientRect();
          let left = 0, right = innerWidth, top = 0, bottom = innerHeight;
          for (let parent = table.parentElement;parent; parent = parent.parentElement) {
            const css = getComputedStyle(parent);
            const box = parent.getBoundingClientRect();
            if (/(auto|scroll|hidden|clip)/.test(css.overflowX)) {
              left = Math.max(left, box.left);
              right = Math.min(right, box.right);
            }
            if (/(auto|scroll|hidden|clip)/.test(css.overflowY)) {
              top = Math.max(top, box.top);
              bottom = Math.min(bottom, box.bottom);
            }
          }
          state.handles.forEach((handle, index) => {
            const x = rtl ? rect.right - edges[index + 1] + spacing : rect.left + edges[index + 1] - spacing;
            const y = row ? Math.max(row.top, top) : 0;
            const height = row ? Math.min(row.bottom, bottom) - y : 0;
            handle.hidden = rect.width === 0 || height <= 0 || x < left || x > right;
            handle.style.left = `${x}px`;
            handle.style.top = `${y}px`;
            handle.style.height = `${height}px`;
            handle.setAttribute("aria-valuenow", String(Math.round(widths[index])));
          });
        }
      });
    }
    const observer = new ResizeObserver(schedule);
    function discover() {
      for (const table of document.querySelectorAll("table")) {
        if (tables.has(table))
          continue;
        const layer = document.createElement("div");
        shadow.append(layer);
        tables.set(table, { layer, handles: [] });
        observer.observe(table);
      }
      schedule();
    }
    new MutationObserver(discover).observe(document.documentElement, { childList: true, subtree: true });
    addEventListener("scroll", schedule, true);
    addEventListener("resize", schedule);
    discover();
  }

  // src/browser/frame_links.ts
  if (!document.querySelector('script[src="/__edit.js"]'))
    installTableColumns();
  var THIS_FRAME = ["", "_self"];
  var ABOVE_FRAME = ["_top", "_parent"];
  if (window.top !== window) {
    document.addEventListener("click", (event) => {
      const link = !event.defaultPrevented && event.target instanceof Element ? event.target.closest("a[href], area[href]") : null;
      if (!link || link.hasAttribute("download"))
        return;
      const target = (link.getAttribute("target") ?? document.querySelector("base[target]")?.getAttribute("target") ?? "").trim().toLowerCase();
      let url;
      try {
        url = new URL(link.getAttribute("href") ?? "", document.baseURI);
      } catch {
        return;
      }
      if (!/^https?:$/.test(url.protocol))
        return;
      const blocked = ABOVE_FRAME.includes(target) || THIS_FRAME.includes(target) && url.origin !== location.origin;
      if (!blocked)
        return;
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", `${link.getAttribute("rel") ?? ""} noopener`.trim());
    });
  }
})();
