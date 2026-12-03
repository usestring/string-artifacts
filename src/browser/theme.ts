// public/ui/theme.js, in the head of every page the service renders, so the theme is set before the page paints.
// The viewer's choice of light, dark or as the system stays in this browser. The artifact's page is someone else's
// and on another origin: it is told the theme in effect by message, and a page that does not listen stays as it is.
// Being on every page, it also keeps the page's menus to one open at a time.
import { keepOneMenuOpen } from "./menus";
import { message } from "./messages";

type Choice = "system" | "light" | "dark";
const CHOICES: Choice[] = ["system", "light", "dark"];
const LABELS: Record<Choice, string> = { system: "Theme: system", light: "Theme: light", dark: "Theme: dark" };
const KEY = "string-artifacts.theme";
const root = document.documentElement;
const dark = window.matchMedia("(prefers-color-scheme: dark)");

function stored(): Choice {
  try {
    const value = localStorage.getItem(KEY);
    return CHOICES.includes(value as Choice) ? (value as Choice) : "system";
  } catch {
    return "system";
  }
}

let choice = stored();
const effective = () => (choice === "system" ? (dark.matches ? "dark" : "light") : choice);

/** Tells the artifact's frame the theme in effect. Its sandbox gives it an opaque origin, so no target origin can name it; the theme is no secret. */
function tellFrame(): void {
  document.querySelector<HTMLIFrameElement>("iframe.frame")?.contentWindow?.postMessage(message("theme", { theme: effective() }), "*");
}

function apply(): void {
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
  const toggle = document.querySelector<HTMLButtonElement>("[data-theme-toggle]");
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
  const toggle = document.querySelector<HTMLButtonElement>("[data-theme-toggle]");
  if (toggle) {
    toggle.hidden = false;
    toggle.addEventListener("click", () => {
      choice = CHOICES[(CHOICES.indexOf(choice) + 1) % CHOICES.length];
      try {
        if (choice === "system") localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, choice);
      } catch {
        // Without storage the choice lasts as long as the page.
      }
      apply();
    });
  }
  document.querySelector("iframe.frame")?.addEventListener("load", tellFrame);
  apply();
});
