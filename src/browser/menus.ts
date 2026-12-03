// One menu open at a time: a details.menu that opens closes every other open one save those it sits inside, and a
// click outside, a click into the artifact's frame or Escape closes them all. Without this script menus stay plain details.

const MENU = "details.menu";

function openMenus(): HTMLDetailsElement[] {
  return [...document.querySelectorAll<HTMLDetailsElement>(`${MENU}[open]`)];
}

/** Closes every open menu that does not hold `keep`, so a menu nested in another leaves its parent open. */
function closeMenus(keep: Node | null = null): void {
  for (const menu of openMenus()) if (!keep || !menu.contains(keep)) menu.open = false;
}

export function keepOneMenuOpen(): void {
  // toggle does not bubble, so it is caught on the way down.
  document.addEventListener(
    "toggle",
    (event) => {
      const menu = event.target;
      if (menu instanceof HTMLDetailsElement && menu.matches(MENU) && menu.open) closeMenus(menu);
    },
    true
  );
  document.addEventListener("click", (event) => {
    if (event.target instanceof Node) closeMenus(event.target);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const inner = openMenus().pop();
    if (!inner) return;
    inner.open = false;
    inner.querySelector("summary")?.focus();
  });
  // A click in the artifact's frame reaches only the frame's own document; this page sees focus leave for it.
  window.addEventListener("blur", () => {
    if (document.activeElement instanceof HTMLIFrameElement) closeMenus();
  });
}
