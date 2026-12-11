/**
 * 2026 Operator Workspace Design System CSS for the PLUR1BUS SSR Control UI.
 *
 * Preserves the OpenClaw Control UI base token names and values (`--bg: #0e1015`,
 * `--accent: #ff5c5c`, `@media (prefers-color-scheme: light)` with `--card: #fff`)
 * while adding live host theme overrides (`data-theme-mode`), proper button
 * hierarchy, styled form controls, sticky workspace tabs with scroll-margin-top,
 * compact scrollable partition lists, collapsible advanced settings drawers,
 * floating toasts, command palette styles, and responsive zero-overflow layout
 * down to 375px.
 */

export function renderDashboardStyles() {
  return `/* The tab runs in an opaque-origin iframe: copy the OpenClaw Control UI tokens
   dark-first, follow prefers-color-scheme: light, and accept live host updates
   through data-theme-mode when postMessage theme sync arrives. */
:root {
  color-scheme: dark;
  --bg: #0e1015; --panel: #11141c; --panel-strong: #191d27; --card: #151922; --bg-elevated: #1e2330;
  --text: #c2c5ce; --text-strong: #f4f4f6; --muted: #8b8f9c;
  --accent: #ff5c5c; --accent-hover: #ff7070; --accent-subtle: #ff5c5c1a;
  --border: #202430; --border-strong: #303647;
  --ok: #22c55e; --warn: #f59e0b; --danger: #f87171; --info: #60a5fa;
  --radius: 12px; --radius-sm: 7px; --radius-full: 9999px;
  --shadow-sm: 0 1px 2px #00000040;
  --shadow-md: 0 10px 28px #00000059;
  --font-body: "Instrument Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
}
@media (prefers-color-scheme: light) {
  :root {
    color-scheme: light;
    --bg: #faf9f7; --panel: #ffffff; --panel-strong: #f4f1ec; --card: #fff; --bg-elevated: #fcfbfa;
    --text: #403c35; --text-strong: #1c1915; --muted: #6b665d;
    --accent: #bd4531; --accent-hover: #a83c29; --accent-subtle: #bd453114;
    --border: #e7e2d9; --border-strong: #d3cdc2;
    --ok: #166534; --warn: #92400e; --danger: #b91c1c; --info: #1d4ed8;
    --shadow-sm: 0 1px 2px #3c2a180d;
    --shadow-md: 0 10px 26px #3c2a181a;
  }
}
:root[data-theme-mode="light"] {
  color-scheme: light;
  --bg: #faf9f7; --panel: #ffffff; --panel-strong: #f4f1ec; --card: #fff; --bg-elevated: #fcfbfa;
  --text: #403c35; --text-strong: #1c1915; --muted: #6b665d;
  --accent: #bd4531; --accent-hover: #a83c29; --accent-subtle: #bd453114;
  --border: #e7e2d9; --border-strong: #d3cdc2;
  --ok: #166534; --warn: #92400e; --danger: #b91c1c; --info: #1d4ed8;
  --shadow-sm: 0 1px 2px #3c2a180d;
  --shadow-md: 0 10px 26px #3c2a181a;
}
:root[data-theme-mode="dark"] {
  color-scheme: dark;
  --bg: #0e1015; --panel: #11141c; --panel-strong: #191d27; --card: #151922; --bg-elevated: #1e2330;
  --text: #c2c5ce; --text-strong: #f4f4f6; --muted: #8b8f9c;
  --accent: #ff5c5c; --accent-hover: #ff7070; --accent-subtle: #ff5c5c1a;
  --border: #202430; --border-strong: #303647;
  --ok: #22c55e; --warn: #f59e0b; --danger: #f87171; --info: #60a5fa;
  --shadow-sm: 0 1px 2px #00000040;
  --shadow-md: 0 10px 28px #00000059;
}
*, *::before, *::after { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0; padding: 16px 20px 44px;
  background: var(--bg); color: var(--text);
  font: 400 14px/1.55 var(--font-body); letter-spacing: -.01em;
  -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;
  overflow-x: clip;
}
main { max-width: 1240px; margin: 0 auto; min-width: 0; }
h1 { margin: 0; color: var(--text-strong); font-size: 21px; font-weight: 700; letter-spacing: -.03em; line-height: 1.2; display: inline-flex; align-items: center; gap: 8px; }
.brand-mark { color: var(--accent); display: inline-flex; align-items: center; }
h2 { margin: 0; color: var(--text-strong); font-size: 16px; font-weight: 650; letter-spacing: -.02em; line-height: 1.3; }
h3 { margin: 0 0 8px; color: var(--text-strong); font-size: 13.5px; font-weight: 600; letter-spacing: -.01em; }
h4 { margin: 12px 0 6px; color: var(--muted); font-size: 11.5px; font-weight: 600; letter-spacing: .05em; text-transform: uppercase; }
p { margin: 6px 0; color: var(--muted); font-size: 13px; line-height: 1.5; }
a { color: var(--accent); text-decoration: none; }
a:hover { color: var(--accent-hover); text-decoration: underline; }
code {
  font-family: var(--font-mono); font-size: .9em; padding: 1px 5px;
  border-radius: 5px; background: color-mix(in srgb, var(--text) 9%, transparent);
  color: var(--text-strong); overflow-wrap: anywhere;
}
strong { color: var(--text-strong); font-weight: 600; }
.icon { flex: 0 0 auto; vertical-align: -2px; }

/* Scroll offsets so sticky navigation never clips anchored headings */
section[aria-labelledby], section[id], h2[id], h3[id] { scroll-margin-top: 84px; }

/* App-Shell Header */
.hero {
  display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between;
  margin-bottom: 14px; padding-bottom: 12px; border-bottom: 1px solid var(--border);
}
.hero-title { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.hero p { margin: 0; font-size: 12.5px; }
.hero-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.cmdk-trigger {
  display: inline-flex; align-items: center; gap: 7px; padding: 5px 10px;
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  background: var(--panel-strong); color: var(--muted); font-size: 12px; font-weight: 500;
  cursor: pointer;
}
.cmdk-trigger:hover { color: var(--text-strong); background: var(--bg-elevated); }
.kbd {
  font-family: var(--font-mono); font-size: 11px; padding: 1px 5px;
  border: 1px solid var(--border-strong); border-radius: 4px;
  background: var(--card); color: var(--muted);
}

/* KPI Strip */
.kpi-strip {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(11.2rem, 1fr));
  gap: 10px; margin-bottom: 14px;
}
.kpi-card {
  display: flex; flex-direction: column; gap: 3px; min-width: 0;
  padding: 11px 13px; background: var(--card);
  border: 1px solid var(--border); border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
}
.kpi-label {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  font-size: 11.5px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em;
  color: var(--muted);
}
.kpi-value {
  font-size: 18px; font-weight: 700; letter-spacing: -.02em;
  color: var(--text-strong); font-variant-numeric: tabular-nums;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.kpi-sub { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kpi-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; background: var(--muted); }
.kpi-dot.is-ok { background: var(--ok); }
.kpi-dot.is-warn { background: var(--warn); }
.kpi-dot.is-danger { background: var(--danger); }
.kpi-dot.is-info { background: var(--info); }

/* Sticky Navigation: Workspace Tabs + Semantic Anchor Jump Bar */
.nav-sticky {
  position: sticky; top: 0; z-index: 10;
  margin: 0 -20px 14px; padding: 8px 20px;
  background: color-mix(in srgb, var(--bg) 92%, transparent);
  backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
  display: flex; flex-direction: column; gap: 6px;
}
.workspace-tabs { display: flex; flex-wrap: nowrap; overflow-x: auto; gap: 6px; scrollbar-width: none; }
.workspace-tabs::-webkit-scrollbar { display: none; }
.ws-tab {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 6px 12px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--panel-strong); color: var(--text); font-size: 12.5px; font-weight: 600;
  white-space: nowrap; cursor: pointer;
}
.ws-tab:hover { color: var(--text-strong); border-color: var(--border-strong); background: var(--bg-elevated); }
.ws-tab.is-active {
  color: var(--text-strong);
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: var(--accent-subtle);
}
.ws-tab-count {
  font-size: 11px; padding: 0 6px; border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--text) 10%, transparent);
  color: var(--text-strong); font-variant-numeric: tabular-nums;
}
.jump {
  display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center;
  margin: 0; padding: 0; background: transparent; border: 0;
}
.jump a {
  padding: 3px 9px; border: 1px solid var(--border); border-radius: var(--radius-full);
  background: var(--panel-strong); color: var(--muted); font-size: 11.5px; font-weight: 500;
  white-space: nowrap;
}
.jump a:hover { color: var(--text-strong); border-color: var(--border-strong); text-decoration: none; }

/* Panels, Cards & Grids */
.section-heading, .card-heading { display: flex; gap: 12px; align-items: flex-start; justify-content: space-between; min-width: 0; }
.section-heading > div, .card-heading > h3 { min-width: 0; }
.panel {
  margin: 14px 0; padding: 16px 18px;
  background: var(--panel); border: 1px solid var(--border);
  border-radius: var(--radius); box-shadow: var(--shadow-sm);
  min-width: 0;
}
.panel.is-tab-hidden { display: none; }
.card {
  padding: 14px; background: var(--card); border: 1px solid var(--border);
  border-radius: var(--radius); box-shadow: var(--shadow-sm); min-width: 0;
}
.card-wide { grid-column: 1 / -1; }
.notice {
  margin-top: 12px; padding: 10px 13px; background: var(--panel-strong);
  border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: 13px;
}
.notice ul { margin: 6px 0 0 18px; padding: 0; }
.notice-pending { border-color: color-mix(in srgb, var(--warn) 48%, transparent); background: color-mix(in srgb, var(--warn) 7%, var(--panel-strong)); }
.notice-result { border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
.notice-danger { border-color: color-mix(in srgb, var(--danger) 48%, transparent); background: color-mix(in srgb, var(--danger) 8%, var(--panel-strong)); }
.grid { display: grid; gap: 12px; margin-top: 12px; align-items: start; }
.grid-2 { grid-template-columns: repeat(auto-fit, minmax(min(21rem, 100%), 1fr)); }
.grid-3 { grid-template-columns: repeat(auto-fit, minmax(min(17.5rem, 100%), 1fr)); }

/* Badges */
.badge {
  display: inline-flex; align-items: center; gap: 5px; padding: 2px 9px;
  border: 1px solid var(--border); border-radius: var(--radius-full);
  background: var(--panel-strong); color: var(--text);
  font-size: 11.5px; font-weight: 600; white-space: nowrap; flex: 0 0 auto;
}
.badge-ready, .badge-enabled, .badge-complete, .badge-configured, .badge-active, .badge-completed {
  color: var(--ok); border-color: color-mix(in srgb, var(--ok) 45%, transparent);
  background: color-mix(in srgb, var(--ok) 12%, transparent);
}
.badge-degraded, .badge-current, .badge-attention, .badge-missing, .badge-pending_review,
.badge-activation_partial, .badge-downloading, .badge-validating, .badge-running, .badge-planned, .badge-ready_to_switch {
  color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, transparent);
  background: color-mix(in srgb, var(--warn) 12%, transparent);
}
.badge-failed, .badge-disabled, .badge-unavailable, .badge-rolled_back, .badge-cancelled {
  color: var(--danger); border-color: color-mix(in srgb, var(--danger) 45%, transparent);
  background: color-mix(in srgb, var(--danger) 12%, transparent);
}
.badge-not_required, .badge-optional, .badge-not_configured, .badge-fixed { color: var(--muted); }
.badge-host_route, .badge-recommended, .badge-selectable {
  color: var(--info); border-color: color-mix(in srgb, var(--info) 45%, transparent);
  background: color-mix(in srgb, var(--info) 12%, transparent);
}

/* Definition Lists & Count Lists */
dl { display: grid; grid-template-columns: minmax(7rem, auto) 1fr; gap: 5px 12px; margin: 0; font-size: 13px; }
dt { color: var(--muted); }
dd { margin: 0; min-width: 0; color: var(--text); overflow-wrap: anywhere; }
.count-list { list-style: none; margin: 0; padding: 0; font-size: 13px; }
.count-list li {
  display: flex; justify-content: space-between; align-items: center; gap: 10px;
  padding: 5px 0; border-bottom: 1px solid var(--border);
}
.count-list li:last-child { border-bottom: 0; }
.count-list li.is-filtered-out { display: none; }
.partition-scroll { max-height: 290px; overflow-y: auto; padding-right: 4px; margin-top: 8px; }
.partition-toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 6px; }
.partition-toolbar input[type="search"] { flex: 1 1 10rem; min-width: 0; }

/* Tables */
.table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; margin-top: 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); }
table { border-collapse: collapse; width: 100%; margin: 0; font-size: 13px; }
th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
tbody tr:last-child td, tbody tr:last-child th { border-bottom: 0; }
thead th {
  color: var(--muted); font-size: 11.5px; font-weight: 600;
  letter-spacing: .04em; text-transform: uppercase;
  background: var(--panel-strong);
}
tbody tr:hover td, tbody tr:hover th { background: color-mix(in srgb, var(--text) 4%, transparent); }
th[scope="row"] { font-weight: 600; color: var(--text-strong); }
/* Media space card: room above a sub-heading that follows a table; long cell text wraps, and a table that is still wider scrolls inside its wrapper */
.media-sub { margin-top: 18px; }
.media-table th, .media-table td { overflow-wrap: anywhere; }
/* A column heading is never broken inside a word ("Endpunkt"): the table scrolls instead */
.table-wrap thead th, .media-table thead th { overflow-wrap: normal; word-break: keep-all; hyphens: manual; }
.media-table table { min-width: 18rem; }
@media (max-width: 480px) { .media-table th, .media-table td { padding: 7px 8px; } }

/* 2026 Button Hierarchy (neutral subtle default; accent ONLY for primary CTAs; semantic outline for danger) */
button {
  font: inherit; font-size: 12.5px; font-weight: 600;
  padding: 6px 12px; border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  background: var(--panel-strong); color: var(--text-strong);
  cursor: pointer; white-space: nowrap;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
button:hover:not(:disabled) {
  background: var(--bg-elevated);
  border-color: color-mix(in srgb, var(--text) 34%, transparent);
}
button:disabled { opacity: .48; cursor: not-allowed; }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.btn-primary {
  background: var(--accent); color: #fff;
  border-color: color-mix(in srgb, var(--accent) 85%, #000);
}
.btn-primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
.button-secondary, .btn-subtle { background: transparent; color: var(--text); border-color: var(--border-strong); }
.button-secondary:hover:not(:disabled), .btn-subtle:hover:not(:disabled) { background: var(--panel-strong); color: var(--text-strong); }
.btn-danger {
  background: color-mix(in srgb, var(--danger) 9%, transparent);
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 42%, transparent);
}
.btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--danger) 18%, transparent);
  border-color: var(--danger);
}
.button-link {
  display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px;
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  background: var(--panel-strong); color: var(--text-strong); font-size: 12.5px; font-weight: 600;
  white-space: nowrap;
}
.button-link:hover { background: var(--bg-elevated); color: var(--text-strong); text-decoration: none; }

/* Styled Form Controls Everywhere */
select, input:not([type="range"]):not([type="checkbox"]):not([type="hidden"]):not([type="submit"]):not([type="button"]) {
  min-height: 32px; padding: 5px 8px;
  font: inherit; font-size: 13px; color: var(--text-strong);
  background: var(--panel-strong); border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm); max-width: 100%;
}
select:focus-visible, input:focus-visible {
  outline: 2px solid var(--accent); outline-offset: 1px;
  border-color: var(--accent);
}
select:disabled, input:disabled { opacity: .62; cursor: not-allowed; }
input[type="range"] {
  accent-color: var(--accent); cursor: pointer; min-height: 24px;
  background: transparent; border: 0; padding: 0;
}
input[type="checkbox"] { accent-color: var(--accent); width: 15px; height: 15px; cursor: pointer; vertical-align: middle; }

/* Inline Form Layouts (Chat, Compaction, Temperament, Reminder Decision, Jev Key) */
.inline-form, .decision-form, .jev-form {
  display: flex; flex-wrap: wrap; gap: 8px 10px; align-items: flex-end; margin: 8px 0 0;
}
.inline-form label, .decision-form label, .jev-form label {
  display: flex; flex-direction: column; gap: 4px; font-size: 12px; font-weight: 600; color: var(--text-strong);
}
.decision-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.decision-actions form { display: inline-flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 0; }
.license-check {
  display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text);
  margin: 0; font-weight: 400;
}

/* Toolbars, Filter Chips & Search */
.toolbar {
  display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between;
  margin-top: 12px; padding: 8px 10px;
  background: var(--panel-strong); border: 1px solid var(--border); border-radius: var(--radius-sm);
}
.chip-group { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
.chip {
  padding: 3px 10px; border: 1px solid var(--border); border-radius: var(--radius-full);
  background: var(--card); color: var(--muted); font-size: 12px; font-weight: 500;
  cursor: pointer;
}
.chip:hover { color: var(--text-strong); border-color: var(--border-strong); }
.chip.is-active {
  color: var(--text-strong); border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: var(--accent-subtle);
}

/* Feature Cards & Advanced Settings Drawer */
.card-list { list-style: none; padding: 0; }
.feature-card { display: flex; flex-direction: column; gap: 6px; }
.feature-card.is-filtered-out, .skill-card.is-filtered-out { display: none; }
.feature-purpose { margin: 0; color: var(--text); font-size: 12.5px; }
.feature-note { margin: 0; font-size: 12px; }
.feature-note .label { color: var(--muted); }
.feature-models { min-width: 0; margin: 8px 0 0; padding: 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: color-mix(in srgb, var(--panel-strong) 55%, transparent); }
.feature-models legend { padding: 0 5px; color: var(--muted); font-size: 11.5px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
.settings { display: grid; gap: 8px; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--border); }
.settings-wide { margin: 6px 0 0; padding: 0; border: 0; }
.setting-row { display: grid; gap: 4px; }
.setting-row label { font-size: 12.5px; color: var(--text-strong); font-weight: 600; }
.setting-row label .hint { display: block; font-weight: 400; }
.setting-row form { margin: 0; }
.setting-field { position: relative; display: flex; gap: 6px; align-items: center; }
.setting-field select:not(.sr-only-select), .setting-field input:not([type="range"]):not([type="checkbox"]) { flex: 1 1 auto; width: 100%; min-width: 0; }
.setting-field input[type="range"] { flex: 1 1 auto; min-width: 0; }
.setting-field button { padding: 5px 10px; font-size: 12px; }
.setting-field output {
  white-space: nowrap; font-variant-numeric: tabular-nums; font-size: 12px;
  font-family: var(--font-mono); color: var(--text-strong);
  padding: 2px 7px; border-radius: var(--radius-sm);
  background: var(--panel-strong); border: 1px solid var(--border);
}
.adv-drawer {
  margin-top: 6px; padding: 7px 10px;
  border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--panel-strong) 45%, transparent);
}
.adv-drawer summary {
  cursor: pointer; font-size: 12px; font-weight: 600; color: var(--muted);
  list-style: none; display: flex; align-items: center; justify-content: space-between;
}
.adv-drawer summary::-webkit-details-marker { display: none; }
.adv-drawer summary:hover { color: var(--text-strong); }
.adv-drawer[open] summary { color: var(--text-strong); margin-bottom: 8px; padding-bottom: 6px; border-bottom: 1px solid var(--border); }
.adv-drawer .settings { margin-top: 0; padding-top: 0; border-top: 0; }

/* Tactile Pill Toggle (JS-enhanced boolean switch keeping real select underneath) */
.pill-toggle {
  position: relative; display: inline-flex; align-items: center; gap: 8px;
  padding: 2px; border: 1px solid var(--border-strong); border-radius: var(--radius-full);
  background: var(--panel-strong); cursor: pointer;
}
.pill-track {
  width: 34px; height: 18px; border-radius: var(--radius-full);
  background: var(--border-strong); position: relative; transition: background-color 140ms ease;
}
.pill-track::after {
  content: ""; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px;
  border-radius: 50%; background: #fff; transition: transform 140ms ease;
}
.pill-toggle[aria-checked="true"] .pill-track { background: var(--ok); }
.pill-toggle[aria-checked="true"] .pill-track::after { transform: translateX(16px); }
.pill-label { font-size: 12px; font-weight: 600; color: var(--text-strong); padding-right: 6px; }
.setting-field select.sr-only-select, .sr-only-select { position: absolute; width: 1px; max-width: 1px; min-height: 0; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); clip-path: inset(50%); border: 0; pointer-events: none; }

/* Workflow, Progress & Embedding Families */
.workflow { list-style: none; padding: 0; margin: 12px 0; display: grid; gap: 6px; }
.workflow-step {
  display: flex; justify-content: space-between; align-items: center; gap: 12px;
  padding: 8px 11px; border-left: 3px solid var(--border-strong);
  background: var(--card); border-radius: var(--radius-sm);
}
.migration-details { margin-top: 10px; }
.migration-progress {
  margin-top: 12px; padding: 11px 13px; border: 1px solid var(--border);
  border-radius: var(--radius-sm); background: var(--card);
}
.progress-heading { display: flex; justify-content: space-between; gap: 12px; font-size: 13px; }
progress { width: 100%; height: 9px; margin-top: 8px; accent-color: var(--accent); border-radius: var(--radius-full); }
.refresh-status { margin-top: 10px; font-size: 12.5px; }
.family-group { margin-top: 12px; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--card); }
.family-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
.family-header h3 { margin: 0; }
.dim-pills { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.dim-form { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0; }

/* Switch Lists & Rows */
.switch-list { list-style: none; margin: 10px 0 0; padding: 0; display: grid; gap: 6px; }
.switch-option {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 9px 11px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--panel-strong);
}
.switch-option.is-current { border-color: color-mix(in srgb, var(--ok) 48%, transparent); background: color-mix(in srgb, var(--ok) 6%, var(--panel-strong)); }
.switch-label { display: block; color: var(--text-strong); font-weight: 600; font-size: 13px; }
.switch-detail { display: block; color: var(--muted); font-size: 12px; }
.switch-stack .switch-option { flex-direction: column; align-items: stretch; gap: 5px; }
.switch-stack .switch-option .badge, .switch-stack .switch-form { align-self: flex-end; }
.switch-form { margin: 0; }
.row-form { display: inline-flex; align-items: center; margin: 0; }
.row-form button { padding: 3px 9px; font-size: 11.5px; font-weight: 600; }
.row-tail { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.row-note { font-size: 11.5px; color: var(--muted); white-space: nowrap; }
.switch-actions { margin-top: 12px; display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-start; }
.action-card { display: flex; flex-direction: column; gap: 4px; max-width: 28rem; }

/* Matrix, Agent Tabs, Headroom & Runtime */
.matrix table { margin-top: 0; table-layout: fixed; min-width: 38rem; }
.matrix th[scope="col"] { text-transform: none; letter-spacing: 0; font-size: 13px; color: var(--text-strong); font-weight: 600; overflow-wrap: anywhere; }
.matrix th .hint { display: block; font-weight: 400; text-transform: none; letter-spacing: 0; }
.matrix th[scope="row"] { width: 11.5rem; }
.matrix td { min-width: 0; }
.matrix td form { display: flex; gap: 6px; align-items: center; margin: 0; }
.matrix select { flex: 1 1 auto; width: 100%; min-width: 0; max-width: 100%; }
.matrix td button { padding: 5px 10px; font-size: 12px; }
.matrix .inherit { display: block; margin-top: 4px; font-size: 12px; }
.matrix .cell-edit { margin-left: 6px; font-size: 12px; white-space: nowrap; }
.matrix-tasks { margin-top: 12px; }
.matrix-tasks summary { cursor: pointer; font-weight: 600; color: var(--text-strong); padding: 4px 0; }
.matrix-tasks[open] summary { margin-bottom: 8px; }
.host-default { margin-top: 12px; padding: 11px 13px; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--panel-strong); }
.host-default h3 { margin-bottom: 4px; }
.agent-tabs { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; margin-top: 12px; }
.agent-tab { padding: 4px 10px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--panel-strong); color: var(--text); font-size: 12.5px; font-weight: 500; }
.agent-tab:hover { color: var(--text-strong); border-color: var(--border-strong); text-decoration: none; }
.agent-tab.is-current { color: var(--text-strong); border-color: color-mix(in srgb, var(--ok) 45%, transparent); background: color-mix(in srgb, var(--ok) 12%, transparent); }
.pending-mark {
  display: inline-block; margin-left: 6px; padding: 1px 7px;
  border: 1px solid color-mix(in srgb, var(--warn) 45%, transparent);
  border-radius: var(--radius-full); background: color-mix(in srgb, var(--warn) 12%, transparent);
  color: var(--warn); font-size: 11px; font-weight: 600; vertical-align: middle;
}
.health-reason { margin-top: 6px; color: var(--text); }
.headroom { display: inline-flex; align-items: center; gap: 8px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.headroom progress { width: 6.5rem; margin: 0; }
.headroom.is-warning { color: var(--warn); }
.headroom.is-critical { color: var(--danger); }
.headroom.is-warning progress { accent-color: var(--warn); }
.headroom.is-critical progress { accent-color: var(--danger); }
.runtime-list li { display: grid; grid-template-columns: minmax(9rem, auto) 1fr auto; gap: 8px; align-items: baseline; }
.runtime-label { color: var(--muted); font-size: 12.5px; }
.gc-meta { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 6px 0 0; font-size: 12px; color: var(--muted); }
.summary { font-variant-numeric: tabular-nums; color: var(--text-strong); font-weight: 600; }
.hint { font-size: 12px; color: var(--muted); }
.cred-label { display: block; }
th[scope="row"] .feature-purpose { display: block; font-weight: 400; color: var(--muted); max-width: 34rem; }
th[scope="row"] .hint { display: block; }
.legend { margin-top: 12px; font-size: 13px; }
.legend summary { cursor: pointer; font-weight: 600; color: var(--text-strong); padding: 4px 0; }
.legend dl { margin-top: 8px; grid-template-columns: minmax(6rem, auto) 1fr; }
.exp-levels { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-top: 8px; }
.exp-level { border: 1px solid var(--border, #3a4050); border-radius: 8px; padding: 10px 12px; }
.exp-level.is-chosen { border-color: var(--ok, #3fb26b); }
.exp-level h4, .exp-scope h3 { margin: 0 0 4px; }
.exp-level ul, .exp-level ol { margin: 4px 0; padding-left: 18px; }
.exp-scope { margin-top: 14px; }
.legend .legend-group { grid-column: 1 / -1; margin-top: 8px; color: var(--text-strong); font-weight: 600; }
.empty { font-style: italic; color: var(--muted); }

/* Skills */
.skill-group { margin-top: 12px; }
.skill-group h3 { margin-bottom: 4px; }
.skill-card { display: flex; flex-direction: column; gap: 6px; }
.skill-card dl { grid-template-columns: minmax(6rem, auto) 1fr; font-size: 12.5px; }
.skill-card details { margin-top: 4px; font-size: 13px; }
.skill-card summary { cursor: pointer; color: var(--text-strong); font-weight: 600; }
.skill-card pre {
  margin: 6px 0 0; padding: 8px 10px; white-space: pre-wrap; overflow-wrap: anywhere;
  font: 12px/1.5 var(--font-mono); background: var(--panel-strong);
  border: 1px solid var(--border); border-radius: var(--radius-sm);
}
.skill-card ul { margin: 6px 0 0 18px; padding: 0; }
.skill-benefit { margin: 0; color: var(--text); }
.skill-benefit .label { color: var(--muted); }
.skill-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.skill-actions form { margin: 0; }

/* Floating Toast & Command Palette (JS-only) */
.toast-host {
  position: fixed; right: 18px; bottom: 18px; z-index: 40;
  display: flex; flex-direction: column; gap: 8px; max-width: min(24rem, calc(100vw - 36px));
  pointer-events: none;
}
.toast {
  pointer-events: auto; display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
  padding: 10px 13px; background: var(--bg-elevated); color: var(--text-strong);
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  box-shadow: var(--shadow-md); font-size: 12.5px;
}
.toast.is-ok { border-left: 3px solid var(--ok); }
.toast.is-warn { border-left: 3px solid var(--warn); }
.toast-close { background: transparent; border: 0; padding: 0 4px; color: var(--muted); font-size: 15px; line-height: 1; }
.cmdk-backdrop {
  position: fixed; inset: 0; z-index: 50; display: none; align-items: flex-start; justify-content: center;
  padding: 10vh 16px 16px; background: #00000073; backdrop-filter: blur(4px);
}
.cmdk-backdrop.is-open { display: flex; }
.cmdk-dialog {
  width: min(34rem, 100%); background: var(--panel); border: 1px solid var(--border-strong);
  border-radius: var(--radius); box-shadow: var(--shadow-md); overflow: hidden;
}
.cmdk-header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--border); }
.cmdk-header input { flex: 1 1 auto; border: 0; background: transparent; padding: 4px; min-height: 28px; }
.cmdk-header input:focus-visible { outline: none; }
.cmdk-list { list-style: none; margin: 0; padding: 6px; max-height: 55vh; overflow-y: auto; }
.cmdk-list button {
  width: 100%; text-align: left; display: flex; justify-content: space-between; align-items: center; gap: 8px;
  background: transparent; border: 0; padding: 8px 10px; border-radius: var(--radius-sm); color: var(--text-strong);
}
.cmdk-list button:hover, .cmdk-list button:focus-visible { background: var(--panel-strong); }
.cmdk-meta { font-size: 11.5px; color: var(--muted); font-weight: 400; }

/* Live Auto-Refresh Control Bar (writable mode only) */
.live-bar {
  display: inline-flex; align-items: center; gap: 7px; padding: 4px 9px;
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  background: var(--panel-strong); font-size: 12px; color: var(--text);
}
.live-dot {
  width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; background: var(--ok);
  box-shadow: 0 0 0 0 color-mix(in srgb, var(--ok) 55%, transparent);
  animation: plur1bus-pulse 2.2s infinite;
}
.live-dot.is-paused { background: var(--muted); animation: none; }
.live-dot.is-busy { background: var(--info); }
.live-bar select { min-height: 24px; padding: 2px 6px; font-size: 11.5px; background: var(--card); border-color: var(--border); }
.live-elapsed { font-size: 11.5px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
@keyframes plur1bus-pulse {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--ok) 55%, transparent); }
  70% { box-shadow: 0 0 0 6px transparent; }
  100% { box-shadow: 0 0 0 0 transparent; }
}

/* Inline ? Help Triggers & Popovers (works zero-JS via :hover/:focus; display:none prevents mobile overflow) */
.title-with-tip, .setting-label-row {
  display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0;
}
.setting-label-row .help-tip { order: 2; }
.title-with-tip h2, .title-with-tip h3 { margin: 0; }
.kpi-label-left { display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
.help-tip {
  position: relative; display: inline-flex; align-items: center; justify-content: center;
  width: 16px; height: 16px; border-radius: 50%; flex: 0 0 auto;
  border: 1px solid var(--border-strong); background: var(--panel-strong);
  color: var(--muted); font-size: 10.5px; font-weight: 700; line-height: 1;
  cursor: help; user-select: none; text-transform: none; letter-spacing: 0;
}
.help-tip:hover, .help-tip:focus-visible, .help-tip.is-open {
  color: var(--text-strong); border-color: var(--accent); background: var(--accent-subtle);
}
.help-popover {
  display: none; position: absolute; left: 50%; bottom: calc(100% + 8px); z-index: 35;
  transform: translateX(calc(-50% + var(--pop-shift, 0px)));
  width: max-content; max-width: min(17.5rem, calc(100vw - 32px));
  padding: 9px 11px; border-radius: var(--radius-sm);
  background: var(--bg-elevated); color: var(--text);
  border: 1px solid var(--border-strong); box-shadow: var(--shadow-md);
  font-size: 12px; font-weight: 400; line-height: 1.45; text-align: left;
  white-space: normal; text-transform: none; letter-spacing: -.005em;
  pointer-events: none;
}
.help-popover strong { display: block; margin-bottom: 3px; color: var(--text-strong); font-size: 12px; }
.help-effect {
  display: block; margin-top: 6px; padding-top: 5px; border-top: 1px solid var(--border);
  font-style: normal; font-size: 11px; font-weight: 600; color: var(--info);
}
.help-tip:hover .help-popover,
.help-tip:focus .help-popover,
.help-tip:focus-within .help-popover,
.help-tip.is-open .help-popover { display: block; }
.help-tip.is-below .help-popover { bottom: auto; top: calc(100% + 8px); }

/* Pure-CSS data-tooltip hover popovers on HTML chips/legend/gauges (display:none avoids scrollWidth leaks) */
[data-tooltip] { position: relative; }
a.pipe-chip[data-tooltip]::after,
.donut-legend-item[data-tooltip]::after,
.gauge-tile[data-tooltip]::after {
  content: attr(data-tooltip);
  display: none; position: absolute; left: 50%; bottom: calc(100% + 6px); z-index: 32;
  transform: translateX(-50%);
  width: max-content; max-width: min(17rem, calc(100vw - 32px));
  padding: 6px 9px; border-radius: var(--radius-sm);
  background: var(--bg-elevated); color: var(--text-strong);
  border: 1px solid var(--border-strong); box-shadow: var(--shadow-md);
  font-size: 11.5px; font-weight: 500; line-height: 1.35; white-space: normal;
  pointer-events: none;
}
a.pipe-chip[data-tooltip]:hover::after, a.pipe-chip[data-tooltip]:focus-visible::after,
.donut-legend-item[data-tooltip]:hover::after, .donut-legend-item[data-tooltip]:focus-visible::after,
.gauge-tile[data-tooltip]:hover::after, .gauge-tile[data-tooltip]:focus-visible::after { display: block; }

/* Visual Analytics Bento & Inline SVG Charts */
.viz-bento { position: relative; display: grid; gap: 12px; margin-bottom: 14px; }
.viz-bento-row { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr); align-items: stretch; }
.viz-card { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.viz-svg { width: 100%; height: auto; display: block; max-width: 100%; }
.viz-svg-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; }
.viz-pipeline { min-width: 640px; }
.pipe-lane-label { fill: var(--muted); font-size: 10px; font-weight: 700; letter-spacing: .07em; }
.pipe-rect { fill: var(--panel-strong); stroke: var(--border-strong); stroke-width: 1.2; transition: stroke 120ms ease, fill 120ms ease; }
.pipe-node.is-ok .pipe-rect { stroke: color-mix(in srgb, var(--ok) 42%, var(--border-strong)); }
.pipe-node.is-warn .pipe-rect, .pipe-node.is-pending .pipe-rect { stroke: color-mix(in srgb, var(--warn) 48%, var(--border-strong)); }
.pipe-node.is-off .pipe-rect { stroke: var(--border); opacity: .82; }
.pipe-node-link { cursor: pointer; text-decoration: none; }
.pipe-node-link:hover .pipe-rect, .pipe-node-link:focus-visible .pipe-rect { fill: var(--bg-elevated); stroke: var(--accent); stroke-width: 1.6; }
.pipe-title { fill: var(--text-strong); font-size: 12px; font-weight: 650; }
.pipe-sub { fill: var(--muted); font-size: 10.5px; font-family: var(--font-mono); }
.pipe-edge { stroke: var(--border-strong); stroke-width: 1.5; }
.pipe-edge.is-active { stroke: color-mix(in srgb, var(--info) 68%, var(--border-strong)); stroke-dasharray: 5 4; animation: plur1bus-flow 1.4s linear infinite; }
.pipe-branch { stroke-width: 1.35; opacity: .85; }
.pipe-dot.is-pending { animation: plur1bus-pulse 1.8s infinite; }
@keyframes plur1bus-flow { to { stroke-dashoffset: -18; } }
.pipe-chip-bar { display: flex; flex-wrap: wrap; gap: 5px; padding-top: 4px; border-top: 1px solid var(--border); }
.pipe-chip {
  display: inline-flex; align-items: center; gap: 5px; padding: 3px 8px;
  border: 1px solid var(--border); border-radius: var(--radius-full);
  background: var(--panel-strong); color: var(--text); font-size: 11.5px; font-weight: 500;
}
.pipe-chip:hover { color: var(--text-strong); border-color: var(--border-strong); text-decoration: none; }

/* Donut Chart */
.donut-layout { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
.viz-donut { width: 152px; height: 152px; flex: 0 0 auto; }
.donut-arc { transition: opacity 120ms ease, stroke-width 120ms ease; cursor: pointer; }
.donut-arc-link:hover .donut-arc, .donut-arc-link:focus-visible .donut-arc { opacity: .82; stroke-width: 21; }
.donut-center-num { fill: var(--text-strong); font-size: 24px; font-weight: 700; font-variant-numeric: tabular-nums; }
.donut-center-sub { fill: var(--muted); font-size: 11.5px; font-weight: 500; }
.donut-legend { display: grid; gap: 6px; flex: 1 1 11rem; min-width: 0; }
.donut-legend-item {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 6px 9px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--panel-strong); color: var(--text); font-size: 12px; font-weight: 500;
  text-decoration: none; cursor: pointer;
}
.donut-legend-item:hover { background: var(--bg-elevated); border-color: var(--border-strong); color: var(--text-strong); text-decoration: none; }
.donut-swatch { width: 9px; height: 9px; border-radius: 3px; flex: 0 0 auto; }
.donut-legend-name { flex: 1 1 auto; text-align: left; }
.donut-legend-val { color: var(--text-strong); font-variant-numeric: tabular-nums; font-size: 12px; }

/* Horizontal Partition & Supersession Bars */
.bar-row-link { cursor: pointer; text-decoration: none; }
.bar-label { fill: var(--text-strong); font-size: 11.5px; font-family: var(--font-mono); font-weight: 500; }
.bar-track { fill: var(--panel-strong); }
.bar-fill { fill: var(--info); transition: opacity 120ms ease; }
.bar-fill.is-lead { fill: var(--accent); }
.bar-row-link:hover .bar-fill, .bar-row-link:focus-visible .bar-fill { opacity: .78; }
.bar-value { fill: var(--muted); font-size: 11px; font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
.bar-sub-val { fill: var(--ok); font-size: 10px; font-family: var(--font-mono); }
.viz-sup-wrap { margin: 8px 0 4px; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--panel-strong); }

/* GC Capacity Radial Gauges */
.gauge-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(8.5rem, 1fr)); gap: 10px; }
.gauge-tile {
  display: flex; flex-direction: column; align-items: center; gap: 4px;
  padding: 10px 8px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--panel-strong); text-align: center;
}
.viz-gauge { width: 88px; height: 88px; }
.gauge-pct { fill: var(--text-strong); font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; }
.gauge-name { font-size: 11.5px; }
.gauge-sub { font-size: 11px; font-variant-numeric: tabular-nums; }

/* Highlight pulse when jumped to via Pipeline or Cmd+K */
.is-jump-highlight { outline: 2px solid var(--accent); outline-offset: 2px; }

a:focus-visible, [tabindex]:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-sm); }

/* Responsive down to 375px with zero horizontal overflow */
@media (max-width: 820px) {
  .viz-bento-row { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 720px) {
  body { padding: 12px 12px 36px; }
  .nav-sticky { margin: 0 -12px 12px; padding: 8px 12px; }
  .panel { padding: 12px 13px; }
  .section-heading, .card-heading { flex-direction: column; align-items: flex-start; gap: 8px; }
  .kpi-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .grid-2, .grid-3 { grid-template-columns: minmax(0, 1fr); }
  .runtime-list li { grid-template-columns: minmax(0, 1fr) auto; }
  .runtime-label { grid-column: 1 / -1; }
  .switch-option { flex-direction: column; align-items: stretch; }
  .switch-option > form, .switch-option > .badge { align-self: flex-end; }
  .setting-field { flex-wrap: wrap; }
  .donut-layout { justify-content: center; }
  .live-bar { flex-wrap: wrap; }
  dl { grid-template-columns: minmax(5.5rem, auto) 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  * { animation: none !important; transition: none !important; }
}`;
}
