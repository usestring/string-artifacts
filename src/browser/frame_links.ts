// The script the content host adds to every HTML page it serves under a view token, public/__links.js once built. A
// framed page cannot go anywhere but the content host: the viewer's frame-src blocks any other address in the frame,
// and the sandbox blocks _top and _parent. So a click on a link that would take the frame elsewhere opens a new tab,
// which the sandbox allows, rather than blanking the page. Links within the content host, and every link on a page
// opened on its own, work as written.

import { installTableColumns } from "./table_columns";

// WHY: the editor owns pointer events and must keep its saved DOM free of viewer controls.
if (!document.querySelector('script[src="/__edit.js"]')) installTableColumns();

const THIS_FRAME = ["", "_self"];
const ABOVE_FRAME = ["_top", "_parent"];

if (window.top !== window) {
  document.addEventListener("click", (event) => {
    const link = !event.defaultPrevented && event.target instanceof Element ? event.target.closest("a[href], area[href]") : null;
    if (!link || link.hasAttribute("download")) return;
    const target = (link.getAttribute("target") ?? document.querySelector("base[target]")?.getAttribute("target") ?? "").trim().toLowerCase();
    let url: URL;
    try {
      // WHY: the attribute rather than .href, which an SVG <a> holds as an object.
      url = new URL(link.getAttribute("href") ?? "", document.baseURI);
    } catch {
      return;
    }
    if (!/^https?:$/.test(url.protocol)) return;
    const blocked = ABOVE_FRAME.includes(target) || (THIS_FRAME.includes(target) && url.origin !== location.origin);
    if (!blocked) return;
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", `${link.getAttribute("rel") ?? ""} noopener`.trim());
  });
}
