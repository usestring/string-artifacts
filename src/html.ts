import type { Visibility } from "./artifacts";
import type { Caller } from "./auth";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Titles, names and descriptions are whatever a publisher sent, so everything interpolated is escaped. */
export function escapeHTML(value: string | number | null | undefined): string {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ESCAPES[character]);
}

const VISIBILITY_LABELS: Record<Visibility, string> = { private: "Only me", org: "Team", public: "Public" };

/** `own` is whether the viewer owns the page: a private page someone shared is not theirs alone. */
export function visibilityBadge(visibility: Visibility, own = true): string {
  return `<span class="badge badge-${visibility}">${visibility === "private" && !own ? "Private" : VISIBILITY_LABELS[visibility]}</span>`;
}

/** How long ago `iso` was, as text: "just now", minutes, hours or days, then the date after a month. */
export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  return seconds < 60
    ? "just now"
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m ago`
      : seconds < 86_400
        ? `${Math.floor(seconds / 3600)}h ago`
        : seconds < 30 * 86_400
          ? `${Math.floor(seconds / 86_400)}d ago`
          : iso.slice(0, 10);
}

/** A moment to the minute, in UTC, as a tooltip or a notification gives it. */
export const utcStamp = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

export function relativeTime(iso: string, now = Date.now()): string {
  return `<time datetime="${escapeHTML(iso)}" title="${escapeHTML(utcStamp(iso))}">${timeAgo(iso, now)}</time>`;
}

/** `text` cut to `max` characters at most, ending in an ellipsis where it was cut. */
export const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

export const plain = (status: number, text: string, headers: Record<string, string> = {}) =>
  new Response(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers }
  });

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

// The dark tokens, which apply when the viewer picked dark or the system is dark and the viewer did not pick light.
const DARK = `color-scheme: dark; --blue: #7ea6ff; --blue-hover: #a3c0ff; --blue-soft: #18233d; --blue-line: #2d4170;
  --ink: #eef1f8; --ink-2: #ccd2de; --ink-3: #9ba4b6; --ink-4: #6e778a; --line: #2a3142; --line-2: #212736;
  --surface: #141925; --canvas: #0c1018; --sunken: #1c2230; --danger: #ff8c80; --danger-soft: #3a1d1b; --danger-line: #5e2c27; --danger-fill: #c2453a; --danger-fill-hover: #d4584c;
  --amber: #f1b558; --amber-soft: #33270f; --amber-line: #5b4419; --green: #66d386; --green-soft: #13301d; --green-line: #24512f;
  --pop: 0 12px 32px rgba(0, 0, 0, 0.5), 0 2px 6px rgba(0, 0, 0, 0.35);
  --primary: #2f63e8; --primary-hover: #4373f0; --hover: #181e2b; --tip: #eef1f8; --tip-ink: #0b1020; --mark: #5c4a12; --logo: invert(1) hue-rotate(180deg);
  --purple: #c3a6f5; --purple-soft: #2a1f40; --purple-line: #463466;
  --diff-del: #3a1d1d; --diff-ins: #15301d; --diff-num-del: #4a2222; --diff-num-ins: #1b3d25; --diff-mark-del: #6b2b2b; --diff-mark-ins: #22603a;
  --diff-hunk: #18213a; --diff-hunk-ink: #9ba4b6; --diff-hunk-num: #1e2946;`;

// String's brand system: cobalt on white, Aileron for text, Instrument Serif for
// display headings, sentence case, pill buttons. Dark mode swaps the tokens: it follows the system unless the
// viewer picked light or dark, which public/ui/theme.js keeps as data-theme on the root.
const CSS = `
@font-face { font-family: "Aileron"; src: url("/fonts/Aileron-Regular.otf") format("opentype"); font-weight: 400; font-display: swap; }
@font-face { font-family: "Aileron"; src: url("/fonts/Aileron-SemiBold.otf") format("opentype"); font-weight: 600; font-display: swap; }
@font-face { font-family: "Instrument Serif"; src: url("/fonts/InstrumentSerif-Regular.ttf") format("truetype"); font-weight: 400; font-display: swap; }
:root { color-scheme: light; --blue: #0647d4; --blue-hover: #053aad; --blue-soft: #ebf0fb; --blue-line: #c9d6f5;
  --ink: #0b1020; --ink-2: #2b3346; --ink-3: #596277; --ink-4: #8a91a3; --line: #e3e6ee; --line-2: #eef0f5;
  --surface: #ffffff; --canvas: #f8f9fc; --sunken: #f2f4f8; --danger: #b3372c; --danger-soft: #fcefed; --danger-line: #efcbc5; --danger-fill: #b3372c; --danger-fill-hover: #962c23;
  --amber: #9a5b06; --amber-soft: #fcf3e3; --amber-line: #efd3a2; --green: #1a7f37; --green-soft: #e9f5ec; --green-line: #bfe2c9;
  --r-sm: 6px; --r: 8px; --r-lg: 12px; --serif: "Instrument Serif", Georgia, serif;
  --sans: "Aileron", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; --pop: 0 12px 32px rgba(11, 16, 32, 0.12), 0 2px 6px rgba(11, 16, 32, 0.06);
  --primary: #0647d4; --primary-hover: #053aad; --hover: #fbfcfe; --tip: #0b1020; --tip-ink: #fff; --mark: #fff1c2; --logo: none;
  --purple: #6a3fb0; --purple-soft: #f2ecfb; --purple-line: #d9c9f2;
  --diff-del: #ffebe9; --diff-ins: #e6ffec; --diff-num-del: #ffd7d5; --diff-num-ins: #ccffd8; --diff-mark-del: #ffc0bd; --diff-mark-ins: #abf2bc;
  --diff-hunk: #eef3fa; --diff-hunk-ink: #5a6478; --diff-hunk-num: #dde7f4; }
:root[data-theme="dark"] { ${DARK} }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${DARK} } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--canvas); color: var(--ink-2); font: 400 14px/1.5 var(--sans); -webkit-font-smoothing: antialiased; }
a { color: var(--blue); text-decoration: none; } a:hover { color: var(--blue-hover); text-decoration: underline; text-underline-offset: 2px; }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
h1, h2, h3 { color: var(--ink); }
header.top { display: flex; align-items: center; gap: 24px; height: 56px; padding: 0 24px; border-bottom: 1px solid var(--line); background: var(--surface); position: sticky; top: 0; z-index: 10; }
.brand { display: flex; align-items: center; gap: 10px; color: var(--ink); } .brand:hover { text-decoration: none; }
.brand img { display: block; height: 20px; width: auto; filter: var(--logo); } .brand span { font: 400 21px/1 var(--serif); color: var(--ink); }
header.top nav { display: flex; gap: 2px; flex: 1; align-self: stretch; align-items: stretch; }
header.top nav a { display: flex; align-items: center; padding: 0 12px; color: var(--ink-3); font-weight: 600; border-bottom: 2px solid transparent; margin-bottom: -1px; }
header.top nav a:hover { color: var(--ink); text-decoration: none; } header.top nav a.on { color: var(--ink); border-bottom-color: var(--blue); }
.me { display: flex; align-items: center; gap: 12px; color: var(--ink-3); font-size: 13px; }
.theme-toggle[hidden] { display: none; }
main { max-width: 1200px; margin: 0 auto; padding: 32px 24px 64px; }
main.narrow { max-width: 880px; }
.page-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 24px; }
.page-head > div:first-child { min-width: 0; }
.page-head .actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.kicker { margin: 0 0 4px; font-size: 13px; font-weight: 600; color: var(--ink-3); } .kicker a { color: var(--ink-3); } .kicker a:hover { color: var(--blue); }
h1 { margin: 0; font: 400 34px/1.1 var(--serif); letter-spacing: -0.005em; overflow-wrap: anywhere; }
h2 { margin: 0; font: 600 15px/1.4 var(--sans); }
.lead { margin: 6px 0 0; max-width: 680px; font-size: 14px; color: var(--ink-3); }
section.block { margin-top: 36px; } section.block:first-of-type { margin-top: 0; }
.block-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; min-height: 34px; }
.block-head > div:first-child { min-width: 0; } .block-head.sub { margin-top: 20px; }
.section-note { margin: 2px 0 0; color: var(--ink-3); font-size: 13px; }
.about h2 { margin: 36px 0 10px; font: 400 24px/1.2 var(--serif); } .about p, .about li { max-width: 680px; } .about ul { padding-left: 18px; } .about li { margin: 6px 0; }
dl.terms { display: grid; grid-template-columns: max-content 1fr; gap: 10px 24px; max-width: 760px; margin: 0; }
dl.terms dt { font-weight: 600; color: var(--ink); } dl.terms dd { margin: 0; color: var(--ink-3); }
.muted { color: var(--ink-3); } .small { font-size: 12.5px; }
button, .button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 34px; font: 600 13px/1 var(--sans); padding: 0 14px; border-radius: 999px;
  border: 1px solid var(--line); background: var(--surface); color: var(--ink); cursor: pointer; white-space: nowrap; transition: background 0.12s, border-color 0.12s; }
button:hover, .button:hover { background: var(--sunken); color: var(--ink); text-decoration: none; }
button.primary, .button.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
button.primary:hover, .button.primary:hover { background: var(--primary-hover); border-color: var(--primary-hover); color: #fff; }
button.danger, .button.danger { color: var(--danger); } button.danger:hover, .button.danger:hover { background: var(--danger-soft); border-color: var(--danger-line); }
button.solid-danger { background: var(--danger-fill); border-color: var(--danger-fill); color: #fff; } button.solid-danger:hover { background: var(--danger-fill-hover); color: #fff; }
button.quiet, .button.quiet { border-color: transparent; background: none; color: var(--ink-3); } button.quiet:hover, .button.quiet:hover { background: var(--sunken); color: var(--ink); }
button.sm, .button.sm, td button, td .button { height: 28px; padding: 0 10px; font-size: 12.5px; }
svg.i { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
button.icon, .button.icon { width: 34px; padding: 0; }
[data-tip] { position: relative; }
[data-tip]:hover::before, [data-tip]:focus-visible::before, [data-tip][data-tip-on]::before { content: attr(data-tip); position: absolute; top: calc(100% + 6px); left: 50%; z-index: 40; transform: translateX(-50%); padding: 4px 8px; border-radius: var(--r-sm); background: var(--tip); color: var(--tip-ink); font: 500 12px/1.3 var(--sans); white-space: nowrap; pointer-events: none; }
details[open] > summary[data-tip]::before { display: none; } .bar .actions > [data-tip]:last-child::before { left: auto; right: 0; transform: none; }
input, select, textarea { font: 400 13.5px var(--sans); color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); }
input, select { height: 34px; padding: 0 10px; } select { padding-right: 28px; } td input, td select { height: 28px; font-size: 12.5px; }
input[type="checkbox"], input[type="radio"] { height: auto; padding: 0; accent-color: var(--blue); }
input:focus, select:focus, textarea:focus { outline: none; border-color: var(--blue); box-shadow: 0 0 0 3px var(--blue-soft); }
textarea { width: 100%; padding: 8px 10px; line-height: 1.5; }
form.inline { display: inline-flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 0; }
.toolbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin: 0 0 16px; flex-wrap: wrap; }
.toolbar form.inline { flex-wrap: nowrap; } .toolbar input[type="search"] { width: 260px; max-width: 100%; }
.grid { list-style: none; padding: 0; margin: 0; background: var(--surface); border: 1px solid var(--line); border-radius: var(--r-lg); }
.card { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 16px; row-gap: 4px; padding: 14px 16px; border-bottom: 1px solid var(--line-2); min-width: 0; }
.card:last-child { border-bottom: 0; } .card:hover { background: var(--hover); }
.card > * { grid-column: 1; } .card > .card-actions { grid-column: 2; grid-row: 1 / span 4; align-self: center; }
.card h3 { margin: 0; font-size: 14.5px; font-weight: 600; overflow-wrap: anywhere; } .card h3 a { color: var(--ink); }
.card > p { margin: 0; color: var(--ink-3); font-size: 13px; display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; }
.card > p.snippet { -webkit-line-clamp: 2; overflow-wrap: anywhere; }
.card.pictured { grid-template-columns: 120px minmax(0, 1fr) auto; } .card.pictured > * { grid-column: 2; } .card.pictured > .card-actions { grid-column: 3; }
.card > a.thumb { grid-column: 1; grid-row: 1 / span 4; align-self: start; aspect-ratio: 1200 / 630; border: 1px solid var(--line); border-radius: var(--r-sm); overflow: hidden; background: var(--sunken); }
.card > a.thumb img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top; }
.snippet mark { background: var(--mark); color: var(--ink); border-radius: 2px; padding: 0 1px; }
.card-actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; justify-content: flex-end; } .card-actions form { margin: 0; }
.card-head { display: flex; align-items: center; gap: 6px; min-width: 0; } .card-head > :first-child { min-width: 0; }
form.star { display: inline-flex; margin: 0; }
form.star button[aria-pressed="true"] { color: var(--amber); } form.star button[aria-pressed="true"] svg.i { fill: currentColor; }
.card-head form.star button, .folder-card form.star button { height: 24px; width: 24px; padding: 0; border-color: transparent; background: none; font-size: 15px; color: var(--ink-4); }
.card-head form.star button:hover, .folder-card form.star button:hover { color: var(--amber); background: var(--sunken); }
.card-head form.star button[aria-pressed="false"] { opacity: 0; } .card:hover .card-head form.star button, .card-head form.star button:focus-visible { opacity: 1; }
form.watch { display: inline-flex; margin: 0; } form.watch button[aria-pressed="true"] { color: var(--blue); background: var(--blue-soft); border-color: var(--blue-line); }
ol.events { list-style: none; margin: 0; padding: 0; background: var(--surface); border: 1px solid var(--line); border-radius: var(--r-lg); }
ol.events li { display: flex; justify-content: space-between; gap: 16px; padding: 12px 16px; border-bottom: 1px solid var(--line-2); } ol.events li:last-child { border-bottom: 0; }
ol.events p { margin: 0; overflow-wrap: anywhere; } ol.events p.small { flex: none; white-space: nowrap; }
.card > p.shared, .folder-card p.shared { margin: 0; font-size: 12.5px; color: var(--ink-3); }
.strip { margin: 0 0 20px; } .strip .label, .side .label { margin: 0 0 6px; font-size: 12px; font-weight: 600; color: var(--ink-4); text-transform: uppercase; letter-spacing: 0.04em; }
.folder-cards { list-style: none; padding: 0; margin: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; }
.folder-card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); padding: 8px 10px 8px 12px; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.folder-card .card-head { justify-content: space-between; } .folder-card .card-head a { font-weight: 600; color: var(--ink); overflow-wrap: anywhere; } .folder-card:hover { border-color: var(--blue-line); }
.meta { color: var(--ink-3); font-size: 12.5px; display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.badge { display: inline-flex; align-items: center; height: 20px; font-size: 11.5px; font-weight: 600; padding: 0 7px; border-radius: var(--r-sm); border: 1px solid; white-space: nowrap; }
.badge-private { color: var(--ink-3); background: var(--sunken); border-color: var(--line); }
.badge-org { color: var(--blue); background: var(--blue-soft); border-color: var(--blue-line); }
.badge-public { color: var(--amber); background: var(--amber-soft); border-color: var(--amber-line); }
.badge-down { color: var(--danger); background: var(--danger-soft); border-color: var(--danger-line); }
.badge-template { color: var(--green); background: var(--green-soft); border-color: var(--green-line); }
a.badge-review { color: var(--amber); background: var(--surface); border-color: var(--amber-line); } a.badge-review:hover { color: var(--amber); background: var(--amber-soft); text-decoration: none; }
.badge-entry { color: var(--ink-2); background: var(--sunken); border-color: var(--line); }
.badge-stale { color: var(--amber); background: var(--amber-soft); border-color: var(--amber-line); }
.badge-claimed { color: var(--purple); background: var(--purple-soft); border-color: var(--purple-line); }
.report { color: var(--ink-3); font-size: 12.5px; }
form.stacked { display: grid; gap: 12px; max-width: 420px; text-align: left; } form.stacked label { display: grid; gap: 6px; font-weight: 600; font-size: 13px; color: var(--ink); }
form.stacked input, form.stacked select, form.stacked textarea { width: 100%; }
.empty { background: var(--surface); border: 1px dashed var(--line); border-radius: var(--r-lg); padding: 40px 24px; text-align: center; color: var(--ink-3); }
.empty p { margin: 4px 0; }
code { font-family: var(--mono); font-size: 0.92em; background: var(--sunken); padding: 1px 5px; border-radius: 4px; color: var(--ink); }
.panel { background: var(--surface); border: 1px solid var(--line); border-radius: var(--r-lg); padding: 20px; margin-bottom: 28px; }
.panel.fresh { border-color: var(--blue-line); box-shadow: 0 0 0 3px var(--blue-soft); }
.panel h2 { margin: 0 0 4px; } .panel h3 { margin: 16px 0 6px; font-size: 13px; font-weight: 600; color: var(--ink-3); }
.secret { width: 100%; font-family: var(--mono); font-size: 13px; color: var(--ink); background: var(--canvas); }
.user-code { margin: 20px 0 4px; font: 600 32px/1.2 var(--mono); letter-spacing: 0.12em; color: var(--ink); }
pre { margin: 0; background: #0b1020; color: #e6eaf3; border-radius: var(--r); padding: 12px 14px; overflow-x: auto; font: 400 12.5px/1.6 var(--mono); }
.table-wrap { background: var(--surface); border: 1px solid var(--line); border-radius: var(--r-lg); overflow-x: auto; }
table { width: 100%; border-collapse: collapse; background: var(--surface); }
th, td { text-align: left; padding: 10px 14px; border-bottom: 1px solid var(--line-2); vertical-align: middle; }
th { font-size: 12px; font-weight: 600; color: var(--ink-4); white-space: nowrap; }
td { font-size: 13.5px; } td.when, td.num { white-space: nowrap; color: var(--ink-3); font-size: 12.5px; }
td.end, th.end { text-align: right; white-space: nowrap; } td.end form, td.end details { display: inline-flex; vertical-align: middle; }
tr:last-child td { border-bottom: 0; } tbody tr:hover td { background: var(--hover); }
tr.revoked td { color: var(--ink-4); } tr.revoked td:first-child { text-decoration: line-through; }
td.none { padding: 28px 14px; text-align: center; color: var(--ink-3); }
.next { display: inline-flex; margin-top: 16px; font-weight: 600; }
.gallery { display: grid; grid-template-columns: 216px minmax(0, 1fr); gap: 32px; align-items: start; }
.side { position: sticky; top: 88px; display: grid; gap: 24px; }
.views, .tree, .tree ul { list-style: none; margin: 0; padding: 0; }
.views a, .tree a { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 10px; border-radius: var(--r); color: var(--ink-2); overflow-wrap: anywhere; font-weight: 500; }
.views a:hover, .tree a:hover { background: var(--sunken); color: var(--ink); text-decoration: none; }
.views a.on, .tree a.on { background: var(--blue-soft); color: var(--blue); font-weight: 600; }
.tree ul { margin: 2px 0 2px 14px; padding-left: 6px; border-left: 1px solid var(--line); }
.tree .more { color: var(--ink-4); }
.new-folder { display: flex; gap: 6px; margin-top: 8px; } .new-folder input { flex: 1; min-width: 0; height: 30px; font-size: 13px; } .new-folder button { height: 30px; }
.crumbs { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; color: var(--ink-4); font-size: 13px; margin-bottom: 6px; }
.crumbs a { color: var(--ink-3); } .crumbs [aria-current] { color: var(--ink); font-weight: 600; }
a.path { display: inline-block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-3); }
a.path::before { content: "/ "; color: var(--ink-4); } a.path:hover { color: var(--blue); }
.notice { background: var(--danger-soft); border: 1px solid var(--danger-line); color: var(--danger); padding: 10px 14px; border-radius: var(--r); margin: 16px 0; }
.card .notice { margin: 4px 0 0; padding: 4px 8px; }
.centered { max-width: 420px; margin: 14vh auto; padding: 0 24px; text-align: center; }
.centered .mark { width: 40px; height: 40px; margin-bottom: 20px; } .centered h1 { margin-bottom: 8px; } .centered .lead { margin: 0 auto 24px; }
.centered form.stacked { margin: 24px auto 0; }
.sign-in-methods { display: grid; gap: 10px; margin: 24px 0 0; } .sign-in-methods + p { margin: 16px 0 0; } .sign-in-methods + p + form.stacked { margin-top: 16px; }
.view-mode { position: fixed; right: 16px; bottom: 16px; z-index: 30; box-shadow: var(--pop); }
body.full-view:not(:has(#comments:target)) > header.top,
body.full-view:not(:has(#comments:target)) > .bar,
body.full-view:not(:has(#comments:target)) .stage > .comments { display: none; }
body.full-view:not(:has(#comments:target)) > .frame { flex: 1; min-height: 0; }
body.viewer { display: flex; flex-direction: column; height: 100vh; height: 100dvh; }
.bar { display: flex; align-items: center; gap: 16px; padding: 10px 24px; flex-wrap: wrap; border-bottom: 1px solid var(--line); background: var(--surface); }
.bar .title { display: grid; gap: 2px; min-width: 0; flex: 1; }
.bar .title-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
.bar h1 { font: 600 16px/1.3 var(--sans); margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.bar .byline { margin: 0; font-size: 12.5px; color: var(--ink-3); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bar .actions { display: flex; align-items: center; gap: 6px; flex: none; flex-wrap: wrap; }
.bar .actions .sep { width: 1px; height: 20px; background: var(--line); margin: 0 4px; }
details.menu .steps { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 0 12px; margin-bottom: 12px; border-bottom: 1px solid var(--line-2); }
details.menu .steps form { margin: 0; } details.menu .steps .button, details.menu .steps button { height: 28px; padding: 0 10px; font-size: 12.5px; }
.edit-bar [data-edit-status] { max-width: 440px; } .edit-bar [data-edit-status] a { margin-left: 6px; } .edit-bar [data-edit-status].refused { color: var(--danger); }
.edit-bar .edit-part { display: inline-flex; gap: 6px; } .edit-bar .edit-part[hidden], .edit-bar .edit-part [hidden] { display: none; }
.edit-bar [data-edit-select][aria-pressed="true"] { color: var(--blue); background: var(--chip); border-color: var(--focus); }
button:disabled { opacity: 0.45; cursor: default; } button:disabled:hover { border-color: var(--line); }
details.menu { position: relative; } details.menu summary { list-style: none; cursor: pointer; }
details.menu summary::-webkit-details-marker { display: none; }
details.menu > summary.button::after { content: ""; width: 6px; height: 6px; margin: -3px 0 0 2px; border-right: 1.5px solid currentColor; border-bottom: 1.5px solid currentColor; transform: rotate(45deg); opacity: 0.55; }
details.menu > summary.danger::after, details.menu > summary.icon::after { display: none; }
details.menu[open] > summary.button { background: var(--sunken); }
details.menu > div { position: absolute; right: 0; top: calc(100% + 6px); z-index: 20; background: var(--surface); border: 1px solid var(--line); border-radius: var(--r-lg); padding: 12px; min-width: 300px; box-shadow: var(--pop); text-align: left; }
.card details.menu > div { left: 0; right: auto; }
details.menu h3 { margin: 0 0 8px; font-size: 13px; font-weight: 600; }
details.menu ol { list-style: none; margin: 0 -4px; padding: 0; max-height: 360px; overflow-y: auto; }
details.menu li a, details.menu li span.current { display: block; padding: 7px 8px; border-radius: var(--r-sm); color: var(--ink); }
details.menu li a:hover { background: var(--sunken); text-decoration: none; } details.menu li span.current { background: var(--blue-soft); }
details.menu p { margin: 0 0 10px; }
details.menu li .made { padding: 8px; color: var(--ink); } details.menu li .made a { display: inline; padding: 0; }
details.menu li .made span.current { display: inline; padding: 0; background: none; font-weight: 600; }
details.menu .confirm { display: grid; gap: 10px; min-width: 260px; } details.menu .confirm form { margin: 0; } details.menu .confirm button { width: 100%; }
.menu-list { display: grid; min-width: 220px; padding: 6px !important; }
.menu-list > a, .menu-list > button, .menu-list > form > button, .menu-list > details > summary { display: flex; width: 100%; justify-content: flex-start; height: 32px; padding: 0 10px; border: 0; border-radius: var(--r-sm); background: none; font-weight: 500; color: var(--ink); }
.menu-list > a:hover, .menu-list > form > button:hover, .menu-list > details > summary:hover { background: var(--sunken); text-decoration: none; }
.menu-list > form { margin: 0; } .menu-list hr { border: 0; border-top: 1px solid var(--line-2); margin: 6px 0; }
.menu-list .danger { color: var(--danger) !important; }
.menu-list > details > div { right: calc(100% + 8px); top: -6px; }
iframe.frame { flex: 1; width: 100%; border: 0; background: #fff; }
.stage { flex: 1; display: flex; min-height: 0; }
details.comments { width: 360px; flex: none; overflow-y: auto; border-left: 1px solid var(--line); background: var(--surface); }
details.comments:not([open]) { width: auto; }
.bar a.comments-jump { display: none; }
details.comments > summary { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 6px; padding: 12px 16px; cursor: pointer; font-weight: 600; color: var(--ink); background: var(--surface); border-bottom: 1px solid var(--line-2); list-style: none; }
details.comments > summary::-webkit-details-marker { display: none; }
details.comments:not([open]) > summary { writing-mode: vertical-rl; padding: 16px 10px; border-bottom: 0; }
details.comments .count { padding: 0 6px; border-radius: var(--r-sm); font-size: 11.5px; line-height: 18px; color: var(--blue); background: var(--blue-soft); }
.comments-body { padding: 14px 16px 24px; display: grid; gap: 14px; }
.comments-body form { margin: 0; } .comments-body textarea { resize: vertical; }
.comment-new { display: grid; gap: 8px; } .comment-buttons { display: flex; gap: 8px; justify-content: flex-end; align-items: center; }
.comment-buttons .choice { margin: 0 auto 0 0; }
.anchor-preview { margin: 0; padding: 6px 10px; border-radius: var(--r); background: var(--blue-soft); color: var(--ink-2); overflow-wrap: anywhere; }
ol.threads, ol.replies { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
li.thread { border: 1px solid var(--line); border-radius: var(--r-lg); padding: 12px; display: grid; gap: 6px; }
li.thread.internal { background: var(--canvas); }
li.thread.flash { border-color: var(--blue); box-shadow: 0 0 0 3px var(--blue-soft); }
li.thread[data-anchored="orphaned"] blockquote { text-decoration: line-through; }
li.thread .where { margin: 0; font-size: 12px; color: var(--ink-4); }
ol.replies { margin-top: 4px; padding-left: 12px; border-left: 2px solid var(--line-2); }
li.thread p { margin: 0; } li.thread .body { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink); }
li.thread .who { font-size: 12.5px; color: var(--ink-3); } li.thread .who strong { color: var(--ink); font-weight: 600; }
li.thread blockquote { margin: 0; padding: 2px 10px; border-left: 2px solid var(--blue); color: var(--ink-3); font-size: 13px; overflow-wrap: anywhere; cursor: pointer; }
.thread-actions { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; } .thread-actions form { margin: 0; }
.thread-actions button:not(.link), .reply-form button { height: 28px; padding: 0 10px; font-size: 12.5px; }
.reply-form { display: grid; gap: 6px; justify-items: end; }
button.link { height: auto; padding: 0; border: 0; background: none; font-size: 12.5px; font-weight: 500; color: var(--ink-3); } button.link:hover { color: var(--ink); background: none; text-decoration: underline; }
button.link.danger { color: var(--danger); }
.badge-external { color: var(--amber); background: var(--amber-soft); border-color: var(--amber-line); } .badge-internal { justify-self: start; color: var(--ink-3); background: var(--sunken); border-color: var(--line); }
details.resolved > summary { cursor: pointer; color: var(--ink-3); font-size: 13px; font-weight: 600; margin-bottom: 8px; }
.comments-mode { display: flex !important; } .comments-mode select { flex: 1; min-width: 0; }
details.menu form.stacked { gap: 10px; min-width: 280px; }
details.menu form.compare { display: flex; align-items: center; gap: 6px; padding: 0 0 12px; margin-bottom: 8px; border-bottom: 1px solid var(--line-2); }
details.menu form.compare select { flex: 1; }
details.menu li.restorable { display: flex; align-items: center; gap: 6px; } details.menu li.restorable > :first-child { flex: 1; }
details.menu li.restorable form { margin: 0 4px 0 0; } details.menu li.restorable button { height: 28px; padding: 0 10px; font-size: 12.5px; }
div.entry-facts { padding: 10px 12px; } .entry-facts dl.terms { gap: 8px 16px; }
.entry-actions { display: flex; gap: 8px; margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--line-2); } .entry-actions form { margin: 0; }
.status { font-size: 12.5px; font-weight: 600; } .status-added { color: var(--green); } .status-removed { color: var(--danger); }
.status-changed { color: var(--amber); } .status-same { color: var(--ink-3); }
main.diff { max-width: none; padding-top: 20px; }
form.range { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0 0 10px; }
form.range h2 { margin: 0 4px 0 0; font: 600 18px/1.3 var(--sans); } form.range .arrow { color: var(--ink-4); }
form.range select { height: 32px; font: 600 13px var(--mono); } form.range button { height: 32px; }
.changes-head { display: flex; align-items: center; justify-content: space-between; gap: 8px 16px; flex-wrap: wrap; margin: 0 0 12px; }
.changes-head .summary { margin: 0; font-size: 13px; color: var(--ink-3); }
main.diff .added { color: var(--green); font-weight: 600; } main.diff .removed { color: var(--danger); font-weight: 600; }
nav.switch { display: inline-flex; padding: 2px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); }
nav.switch a { padding: 3px 12px; border-radius: 999px; font-size: 12.5px; font-weight: 600; color: var(--ink-3); }
nav.switch a:hover { color: var(--ink); text-decoration: none; } nav.switch a[aria-current] { background: var(--sunken); color: var(--ink); }
.changes.with-list { display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: 16px; align-items: start; }
nav.file-list { position: sticky; top: 72px; max-height: calc(100vh - 88px); overflow-y: auto; padding: 6px; border: 1px solid var(--line); border-radius: var(--r-lg); background: var(--surface); }
nav.file-list ul { list-style: none; margin: 0; padding: 0; }
nav.file-list a { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: var(--r-sm); color: var(--ink-2); }
nav.file-list a:hover { background: var(--sunken); text-decoration: none; } nav.file-list a[aria-current] { background: var(--blue-soft); color: var(--ink); }
nav.file-list .path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 12px var(--mono); }
nav.file-list details > summary { padding: 6px 8px; font-size: 12.5px; color: var(--ink-3); cursor: pointer; }
main.diff .status { display: inline-flex; align-items: center; flex: none; height: 20px; padding: 0 7px; border: 1px solid; border-radius: 999px; font: 600 11.5px var(--sans); }
main.diff .status-added { color: var(--green); background: var(--green-soft); border-color: var(--green-line); }
main.diff .status-removed { color: var(--danger); background: var(--danger-soft); border-color: var(--danger-line); }
main.diff .status-changed { color: var(--amber); background: var(--amber-soft); border-color: var(--amber-line); }
main.diff .status-same { color: var(--ink-3); background: var(--sunken); border-color: var(--line); }
details.file { min-width: 0; overflow: hidden; border: 1px solid var(--line); border-radius: var(--r-lg); background: var(--surface); }
details.file > summary { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 12px; background: var(--canvas); cursor: pointer; list-style: none; }
details.file > summary::-webkit-details-marker { display: none; }
details.file > summary::before { content: ""; width: 6px; height: 6px; margin: 0 4px 0 2px; border-right: 1.5px solid var(--ink-3); border-bottom: 1.5px solid var(--ink-3); transform: rotate(-45deg); }
details.file[open] > summary { border-bottom: 1px solid var(--line); } details.file[open] > summary::before { transform: rotate(45deg); }
details.file .path { min-width: 0; font: 600 12.5px var(--mono); color: var(--ink); overflow-wrap: anywhere; }
details.file .diffstat { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; font: 600 12px var(--mono); color: var(--ink-3); }
.blocks { display: inline-flex; gap: 1px; } .blocks span { width: 8px; height: 8px; border-radius: 1px; }
.blocks .b-add { background: var(--green); } .blocks .b-del { background: var(--danger); } .blocks .b-none { background: var(--line); }
details.file .note { margin: 0; padding: 16px; color: var(--ink-3); }
.file-body, .pane { overflow-x: auto; } .panes { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); } .pane + .pane { border-left: 1px solid var(--line); }
table.diff { width: 100%; background: var(--surface); font: 12px/20px var(--mono); }
table.diff td { padding: 0 10px; border: 0; vertical-align: top; white-space: pre; font: inherit; color: var(--ink); }
table.diff td.num { width: 52px; text-align: right; color: var(--ink-4); background: var(--surface); user-select: none; }
table.diff td.num-del { color: var(--ink-3); background: var(--diff-num-del); } table.diff td.num-ins { color: var(--ink-3); background: var(--diff-num-ins); }
table.diff td.ctx, table.diff td.del, table.diff td.ins { padding-left: 0; }
table.diff td.ctx::before, table.diff td.del::before, table.diff td.ins::before { content: " "; display: inline-block; width: 22px; text-align: center; }
table.diff td.del::before { content: "−"; } table.diff td.ins::before { content: "+"; }
table.diff td.ctx { background: var(--surface); } table.diff td.del { background: var(--diff-del); } table.diff td.ins { background: var(--diff-ins); }
table.diff td.none { padding: 0; background: var(--canvas); }
table.diff tr.hunk td { background: var(--diff-hunk); color: var(--diff-hunk-ink); } table.diff tr.hunk td.num { background: var(--diff-hunk-num); } table.diff tr.hunk td:not(.num) { padding-left: 32px; }
table.diff del, table.diff ins { text-decoration: none; }
table.diff mark { color: inherit; border-radius: 2px; } table.diff del mark { background: var(--diff-mark-del); } table.diff ins mark { background: var(--diff-mark-ins); }
table.diff .eof { margin-left: 8px; padding: 0 6px; border: 1px solid var(--line); border-radius: 999px; background: var(--surface); font: 11px/16px var(--sans); color: var(--ink-3); }
table.diff tr { height: 20px; } table.split { width: max-content; min-width: 100%; }
form.stack { display: grid; gap: 20px; }
form.stack fieldset { border: 0; padding: 0; margin: 0; min-width: 0; display: grid; gap: 8px; }
form.stack legend { padding: 0; margin-bottom: 8px; font-weight: 600; font-size: 13px; color: var(--ink); }
form.stack > label.field { display: grid; gap: 6px; font-weight: 600; font-size: 13px; color: var(--ink); max-width: 420px; }
form.stack .choice, label.check { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0; }
form.stack .choice { padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--r); background: var(--surface); }
form.stack .choice:has(input:checked) { border-color: var(--blue-line); background: var(--blue-soft); }
.form-foot { display: flex; gap: 8px; align-items: center; padding-top: 16px; border-top: 1px solid var(--line-2); }
.form-foot .muted { margin-left: auto; }
label.check { font-size: 13px; padding: 3px 0; } label.check .muted { font-family: var(--mono); font-size: 11.5px; }
table.picker td:last-child { width: 1%; white-space: nowrap; }
.tools { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0 24px; padding-top: 4px; }
details.limits { border: 1px solid var(--line); border-radius: var(--r); padding: 0 12px; background: var(--surface); }
details.limits[open] { padding-bottom: 12px; }
details.limits summary { cursor: pointer; font-weight: 600; font-size: 13px; color: var(--ink); padding: 9px 0; }
form.inline details.limits[open] { flex-basis: 100%; }
details.create > summary { list-style: none; } details.create > summary::-webkit-details-marker { display: none; }
details.create[open] > summary { display: none; }
.share { min-width: 380px; } .share ul { list-style: none; margin: 0 0 10px; padding: 0; }
.share li { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--line-2); } .share li:last-child { border-bottom: 0; }
.share li > span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
td.detail { font-family: var(--mono); font-size: 11.5px; max-width: 360px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.share li button { height: 26px; padding: 0 8px; font-size: 12px; }
.share form.add { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 12px; border-top: 1px solid var(--line-2); } .share form.add input { flex: 1; min-width: 160px; }
.links { min-width: 400px; max-width: 480px; display: grid; gap: 12px; } .links > p { margin: 0; }
.embed { min-width: 400px; max-width: 520px; } .embed { display: grid; gap: 10px; padding: 4px; } .embed form { margin: 0; } .embed label.check { display: flex; font-weight: 400; } details.menu .embed label.check input { width: auto; }
.links .link { display: grid; gap: 8px; margin: 0; } .links .link p { margin: 0; }
.links .link form { margin: 0; } .links label { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 180px; }
.links input[type="password"] { flex: 1; min-width: 160px; } .links ol { margin: 0; padding: 10px 0 0; border-top: 1px solid var(--line-2); }
.links li { padding: 3px 0; } .links .link + .link { padding-top: 12px; border-top: 1px solid var(--line-2); }
.links .copy { display: flex; gap: 6px; } .links .copy .secret { flex: 1; min-width: 0; }
.links details.edit { display: grid; gap: 8px; } .links details.edit > summary { color: var(--blue); cursor: pointer; }
.links fieldset { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; margin: 0; padding: 0; border: 0; min-width: 0; }
.links fieldset legend { padding: 0; margin-bottom: 4px; } .links label.choice { flex: none; flex-direction: row; align-items: center; gap: 6px; min-width: 0; }
.links .reveal { padding: 10px; border: 1px solid var(--blue-line); border-radius: var(--r-lg); background: var(--blue-soft); }
.crumbs-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.crumbs-row .actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
td .kind { display: block; font-size: 12px; color: var(--ink-4); }
.subnav { display: flex; gap: 4px; flex-wrap: wrap; margin: -8px 0 28px; }
.subnav a { padding: 4px 10px; border-radius: 999px; color: var(--ink-3); font-size: 13px; font-weight: 600; background: var(--surface); border: 1px solid var(--line); }
.subnav a:hover { color: var(--ink); text-decoration: none; border-color: var(--ink-4); }
.filters { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; } .filters input:not([type="date"]) { width: 170px; }
.page-head > details.create[open] { flex-basis: 100%; order: 3; } .page-head > details.create[open] .panel { margin: 0; }
.bar .byline a.path { display: inline; vertical-align: baseline; }
.menu-list > details > summary::after { margin: 0 0 0 auto !important; transform: rotate(-45deg) !important; }
.share { display: grid; gap: 8px; } .share h3 { margin: 6px 0 0; } .share h3:first-child { margin-top: 0; } .share form.inline select { flex: 1; }
.share form.add input[type="email"] { flex-basis: 100%; } .share form.add select[name="principal_id"] { flex: 1; }
.reply-form textarea { min-height: 34px; }
div.analytics { width: 520px; max-height: 70vh; overflow-y: auto; padding: 12px 16px; }
.analytics h3 { margin: 16px 0 6px; font-size: 12.5px; font-weight: 600; color: var(--ink-3); }
.analytics .audience { margin: 8px 0 12px; padding: 8px 0; border-bottom: 1px solid var(--line-2); } .analytics .audience p { margin: 0 0 6px; }
.analytics .audience form.add { display: flex; gap: 6px; } .analytics .audience form.add input { flex: 1; min-width: 160px; } .analytics .audience li { display: flex; justify-content: space-between; align-items: center; }
details.menu .analytics li a { display: inline; padding: 0; } section.analytics { max-width: 760px; } section.analytics form { margin-top: 18px; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; margin: 8px 0 4px; }
.stat { background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); padding: 10px 12px; font-size: 12.5px; color: var(--ink-3); }
.stat b { display: block; font-size: 20px; font-weight: 600; color: var(--ink); }
.analytics ul { list-style: none; margin: 0; padding: 0; }
.analytics ul.columns { display: flex; align-items: flex-end; gap: 2px; height: 64px; border-bottom: 1px solid var(--line); }
.columns li { flex: 1; max-width: 24px; height: 100%; display: flex; align-items: flex-end; }
.columns .fill { display: block; width: 100%; background: var(--blue); border-radius: 4px 4px 0 0; }
.analytics p.axis { display: flex; justify-content: space-between; margin: 4px 0 0; }
.bars li { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) 8.5em; gap: 10px; align-items: center; padding: 3px 0; }
.bars .label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink); }
.bars .track { height: 10px; } .bars .fill { display: block; height: 100%; min-width: 2px; background: var(--blue); border-radius: 0 4px 4px 0; }
.bars .value { font-size: 12.5px; color: var(--ink-2); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.people li { display: flex; justify-content: space-between; gap: 12px; padding: 3px 0; color: var(--ink); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@media (max-width: 960px) { .gallery { grid-template-columns: minmax(0, 1fr); gap: 16px; } .side { position: static; }
  .views { display: flex; gap: 4px; overflow-x: auto; } .views a { white-space: nowrap; }
  .bar { flex-wrap: wrap; } .bar .actions { flex: 1 1 100%; flex-wrap: wrap; } .bar .actions .sep { display: none; }
  .changes.with-list { grid-template-columns: minmax(0, 1fr); } nav.file-list { position: static; max-height: none; } }
@media (max-width: 720px) { .stage { flex-direction: column; overflow-y: auto; } .stage iframe.frame { flex: none; height: 100%; }
  .bar { gap: 8px 16px; }
  details.comments { width: auto; border-left: 0; border-top: 1px solid var(--line); overflow-y: visible; scroll-margin-top: 8px; }
  details.comments:not([open]) > summary { writing-mode: horizontal-tb; } .bar a.comments-jump { display: inline-flex; } }
@media (max-width: 640px) { header.top { height: auto; flex-wrap: wrap; padding: 10px 16px 0; gap: 8px 16px; }
  header.top nav { order: 3; flex-basis: 100%; flex-wrap: wrap; overflow-x: auto; } header.top nav a { padding: 10px 10px; } header.top nav a:first-child { padding-left: 0; }
  dl.terms { grid-template-columns: 1fr; gap: 2px; } dl.terms dd { margin-bottom: 10px; } .me span { display: none; } main { padding: 20px 16px 48px; } h1 { font-size: 28px; }
  .bar { padding: 10px 16px; } .toolbar form.inline { flex-wrap: wrap; } .toolbar input[type="search"] { width: 100%; }
  details.menu > div { position: fixed; left: 16px; right: 16px; top: auto; min-width: 0; max-height: 70vh; overflow-y: auto; }
  .menu-list > details > div { right: 16px; top: auto; }
  .card { grid-template-columns: minmax(0, 1fr); } .card > .card-actions { grid-column: 1; grid-row: auto; justify-content: flex-start; }
  .card.pictured { grid-template-columns: 88px minmax(0, 1fr); } .card.pictured > .card-actions { grid-column: 2; }
  .card-head form.star button[aria-pressed="false"] { opacity: 1; } ol.events li { flex-direction: column; gap: 2px; }
  table.stack thead { display: none; } table.stack, table.stack tbody, table.stack tr, table.stack td { display: block; }
  table.stack tr { padding: 10px 0; border-bottom: 1px solid var(--line-2); } table.stack tr:last-child { border-bottom: 0; }
  table.stack td { padding: 2px 14px; border-bottom: 0; text-align: left; overflow-wrap: anywhere; } table.stack td:empty { display: none; } table.stack td[data-label]::before { content: attr(data-label) " "; color: var(--ink-4); font-size: 12px; }
  .block-head form.inline { width: 100%; flex-wrap: wrap; } .block-head form.inline input { flex: 1; min-width: 0; }
  form.inline, select { max-width: 100%; } main form.inline select { max-width: 100%; min-width: 0; flex: 1 1 auto; }
  table.stack td.end { padding-top: 8px; } .share, .links, .embed { min-width: 0; } div.analytics { width: auto; }
  body.viewer header.top { padding-bottom: 10px; } body.viewer header.top nav, body.viewer .theme-toggle { display: none; } }
`;

/** Light, dark or as the system: hidden until public/ui/theme.js runs it, since nothing else can. */
const THEME_TOGGLE = '<button class="quiet sm theme-toggle" type="button" data-theme-toggle hidden>Theme</button>';

export type LayoutOptions = {
  title: string;
  caller: Caller | null;
  body: string;
  active?: "gallery" | "agents" | "org" | "admin" | "settings" | "about";
  bodyClass?: string;
  returnPath?: string;
  /** Off where the page body already offers to sign in. */
  showSignIn?: boolean;
  /** Tags for the head, already escaped: a page's Open Graph card. */
  head?: string;
};

export function layout(options: LayoutOptions): string {
  const { caller } = options;
  const link = (key: LayoutOptions["active"], href: string, label: string) =>
    `<a href="${href}"${options.active === key ? ' class="on"' : ""}>${label}</a>`;
  const admin = caller?.isAdmin || caller?.organizationAdmin;
  const nav = caller
    ? `<nav>${link("gallery", "/", "Gallery")}${link("agents", "/agents", "Agents")}${admin ? link("admin", "/admin", "Admin") : ""}${link("settings", "/settings", "Settings")}${link("about", "/about", "About")}</nav>
<div class="me">${THEME_TOGGLE}<span>${escapeHTML(caller.principal.email ?? caller.principal.name)}</span>
<form class="inline" method="post" action="/auth/logout"><button class="quiet sm" type="submit">Sign out</button></form></div>`
    : `<nav>${link("about", "/about", "About")}</nav><div class="me">${THEME_TOGGLE}${options.showSignIn === false ? "" : `<a class="button primary" href="/auth/login?return=${encodeURIComponent(options.returnPath ?? "/")}">Sign in</a>`}</div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHTML(options.title)} · String Artifacts</title>${options.head ? `\n${options.head}` : ""}
<link rel="icon" type="image/svg+xml" href="/brand/string-mark.svg">
<script src="/ui/theme.js"></script>
<style>${CSS}</style></head>
<body${options.bodyClass ? ` class="${options.bodyClass}"` : ""}>
<header class="top"><a class="brand" href="/" aria-label="String Artifacts home"><img src="/brand/string-logo.svg" alt="String" width="97" height="24"><span>Artifacts</span></a>${nav}</header>
${options.body}
</body></html>`;
}
