// Built from src/browser/theme.ts by `bun run build:browser`; edit that file, not this one.
(() => {
  // src/browser/menus.ts
  var MENU = "details.menu";
  function openMenus() {
    return [...document.querySelectorAll(`${MENU}[open]`)];
  }
  function closeMenus(keep = null) {
    for (const menu of openMenus())
      if (!keep || !menu.contains(keep))
        menu.open = false;
  }
  function keepOneMenuOpen() {
    document.addEventListener("toggle", (event) => {
      const menu = event.target;
      if (menu instanceof HTMLDetailsElement && menu.matches(MENU) && menu.open)
        closeMenus(menu);
    }, true);
    document.addEventListener("click", (event) => {
      if (event.target instanceof Node)
        closeMenus(event.target);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape")
        return;
      const inner = openMenus().pop();
      if (!inner)
        return;
      inner.open = false;
      inner.querySelector("summary")?.focus();
    });
    window.addEventListener("blur", () => {
      if (document.activeElement instanceof HTMLIFrameElement)
        closeMenus();
    });
  }

  // src/browser/messages.ts
  var PREFIX = "string-artifacts.";
  var MAX_MESSAGE = 16 * 1024;
  var MAX_STATE_MESSAGE = 64 * 1024;
  var MAX_DOCUMENT_BYTES = 16 * 1024;
  function message(kind, fields = {}) {
    return { ...fields, type: `${PREFIX}${kind}` };
  }

  // src/browser/theme.ts
  var CHOICES = ["system", "light", "dark"];
  var LABELS = { system: "Theme: system", light: "Theme: light", dark: "Theme: dark" };
  var KEY = "string-artifacts.theme";
  var root = document.documentElement;
  var dark = window.matchMedia("(prefers-color-scheme: dark)");
  function stored() {
    try {
      const value = localStorage.getItem(KEY);
      return CHOICES.includes(value) ? value : "system";
    } catch {
      return "system";
    }
  }
  var choice = stored();
  var effective = () => choice === "system" ? dark.matches ? "dark" : "light" : choice;
  function tellFrame() {
    document.querySelector("iframe.frame")?.contentWindow?.postMessage(message("theme", { theme: effective() }), "*");
  }
  function apply() {
    if (choice === "system")
      root.removeAttribute("data-theme");
    else
      root.setAttribute("data-theme", choice);
    const toggle = document.querySelector("[data-theme-toggle]");
    if (toggle) {
      toggle.textContent = LABELS[choice];
      toggle.setAttribute("aria-label", `${LABELS[choice]}. Change theme`);
    }
    tellFrame();
  }
  apply();
  dark.addEventListener("change", apply);
  keepOneMenuOpen();
  document.addEventListener("DOMContentLoaded", () => {
    const toggle = document.querySelector("[data-theme-toggle]");
    if (toggle) {
      toggle.hidden = false;
      toggle.addEventListener("click", () => {
        choice = CHOICES[(CHOICES.indexOf(choice) + 1) % CHOICES.length];
        try {
          if (choice === "system")
            localStorage.removeItem(KEY);
          else
            localStorage.setItem(KEY, choice);
        } catch {}
        apply();
      });
    }
    document.querySelector("iframe.frame")?.addEventListener("load", tellFrame);
    apply();
  });
})();
