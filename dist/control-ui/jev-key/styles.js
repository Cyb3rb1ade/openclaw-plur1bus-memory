/**
 * dist/control-ui/jev-key/styles.js
 *
 * Scoped 2026 operator design system for the native PLUR1BUS Control UI.
 * All selectors are strictly prefixed with `.plur1bus-app` so nothing leaks
 * into OpenClaw's Light DOM shell. Inherits OpenClaw's CSS custom properties
 * for seamless automatic Dark & Light theme synchronization.
 */

export const STYLE_ELEMENT_ID = "plur1bus-native-styles";

export const NATIVE_STYLES = `
.plur1bus-app {
  --pb-bg: var(--bg, var(--oc-bg-page, #0e1015));
  --pb-surface: var(--panel, var(--oc-bg-surface, #13161d));
  --pb-surface-2: var(--panel-strong, var(--bg-elevated, var(--oc-bg-elevated, #191d26)));
  --pb-card: var(--card, var(--oc-surface-card, #161a23));
  --pb-hover: var(--bg-hover, var(--oc-surface-interactive-hover, color-mix(in srgb, var(--pb-text) 6%, transparent)));
  --pb-text: var(--text, var(--oc-text-secondary, #c7c9d1));
  --pb-text-strong: var(--text-strong, var(--oc-text-primary, #f4f5f7));
  --pb-muted: var(--muted, var(--oc-text-muted, #8b8f9c));
  --pb-border: var(--border, var(--oc-border-subtle, #232734));
  --pb-border-strong: var(--border-strong, var(--oc-border-strong, #33394b));
  --pb-accent: var(--accent, var(--primary, var(--oc-accent-primary, #ff5c5c)));
  --pb-accent-fg: var(--primary-foreground, #ffffff);
  --pb-accent-soft: color-mix(in srgb, var(--pb-accent) 14%, transparent);
  --pb-ok: var(--ok, var(--oc-status-success-fg, #22c55e));
  --pb-warn: var(--warn, var(--oc-status-warning-fg, #f59e0b));
  --pb-danger: var(--danger, var(--oc-status-error-fg, #f87171));
  --pb-info: var(--info, var(--oc-status-info-fg, #60a5fa));
  --pb-radius: var(--radius, var(--oc-radius-surface, 12px));
  --pb-radius-sm: 8px;
  --pb-radius-xs: 6px;
  --pb-radius-full: 9999px;
  --pb-font: var(--font-body, var(--oc-font-body, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif));
  --pb-mono: var(--mono, var(--oc-font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace));
  --pb-shadow: 0 1px 2px rgba(0, 0, 0, 0.18), 0 8px 24px rgba(0, 0, 0, 0.14);

  box-sizing: border-box;
  width: 100%;
  min-height: 100%;
  color: var(--pb-text);
  background: var(--pb-bg);
  font-family: var(--pb-font);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  position: relative;
}

.plur1bus-app *, .plur1bus-app *::before, .plur1bus-app *::after {
  box-sizing: border-box;
}

.plur1bus-app code, .plur1bus-app .pb-mono {
  font-family: var(--pb-mono);
  font-size: 0.88em;
}

.plur1bus-app code {
  padding: 1px 6px;
  border-radius: var(--pb-radius-xs);
  background: color-mix(in srgb, var(--pb-text) 9%, transparent);
  color: var(--pb-text-strong);
  overflow-wrap: anywhere;
}

.plur1bus-app .pb-num {
  font-variant-numeric: tabular-nums;
}

.plur1bus-app a {
  color: var(--pb-accent);
  text-decoration: none;
}
.plur1bus-app a:hover { text-decoration: underline; }

.plur1bus-app :focus-visible {
  outline: 2px solid var(--pb-accent);
  outline-offset: 2px;
}

/* Shell Layout */
.plur1bus-app .pb-shell {
  display: grid;
  grid-template-columns: 258px minmax(0, 1fr);
  min-height: 100%;
  max-width: 1520px;
  margin: 0 auto;
}

.plur1bus-app .pb-sidebar {
  position: sticky;
  top: 0;
  align-self: start;
  height: 100vh;
  max-height: 100%;
  overflow-y: auto;
  padding: 20px 14px;
  border-right: 1px solid var(--pb-border);
  background: var(--pb-surface);
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.plur1bus-app .pb-brand {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 6px;
}

.plur1bus-app .pb-brand-title {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-brand-dot {
  width: 9px;
  height: 9px;
  border-radius: var(--pb-radius-full);
  background: var(--pb-accent);
  box-shadow: 0 0 0 3px var(--pb-accent-soft);
  flex-shrink: 0;
}

.plur1bus-app .pb-nav {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.plur1bus-app .pb-nav-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 9px 10px;
  border: 1px solid transparent;
  border-radius: var(--pb-radius-sm);
  background: transparent;
  color: var(--pb-text);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}

.plur1bus-app .pb-nav-btn:hover {
  background: var(--pb-hover);
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-nav-btn.is-active {
  background: var(--pb-accent-soft);
  border-color: color-mix(in srgb, var(--pb-accent) 32%, transparent);
  color: var(--pb-text-strong);
  font-weight: 600;
}

.plur1bus-app .pb-nav-label {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plur1bus-app .pb-nav-pill {
  padding: 1px 7px;
  border-radius: var(--pb-radius-full);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: var(--pb-surface-2);
  color: var(--pb-muted);
  border: 1px solid var(--pb-border);
  flex-shrink: 0;
}

.plur1bus-app .pb-nav-pill.is-warn {
  background: color-mix(in srgb, var(--pb-warn) 16%, transparent);
  border-color: color-mix(in srgb, var(--pb-warn) 42%, transparent);
  color: var(--pb-warn);
}

.plur1bus-app .pb-sidebar-footer {
  margin-top: auto;
  padding-top: 12px;
  border-top: 1px solid var(--pb-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.plur1bus-app .pb-host-links {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.plur1bus-app .pb-host-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 5px 9px;
  border: 1px solid var(--pb-border);
  border-radius: var(--pb-radius-xs);
  background: var(--pb-surface-2);
  color: var(--pb-text);
  font-size: 12px;
  font-weight: 500;
}

.plur1bus-app .pb-host-link:hover {
  border-color: var(--pb-border-strong);
  color: var(--pb-text-strong);
  text-decoration: none;
}

/* Main Content */
.plur1bus-app .pb-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.plur1bus-app .pb-topbar {
  position: sticky;
  top: 0;
  z-index: 12;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 24px;
  border-bottom: 1px solid var(--pb-border);
  background: color-mix(in srgb, var(--pb-bg) 92%, transparent);
  backdrop-filter: blur(10px);
}

.plur1bus-app .pb-topbar-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.plur1bus-app .pb-page-title {
  margin: 0;
  font-size: 17px;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-topbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.plur1bus-app .pb-cmdk-trigger {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 11px;
  border: 1px solid var(--pb-border-strong);
  border-radius: var(--pb-radius-sm);
  background: var(--pb-surface-2);
  color: var(--pb-muted);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}

.plur1bus-app .pb-cmdk-trigger:hover {
  color: var(--pb-text-strong);
  border-color: var(--pb-accent);
}

.plur1bus-app kbd {
  padding: 1px 5px;
  border: 1px solid var(--pb-border-strong);
  border-radius: 4px;
  background: var(--pb-surface);
  color: var(--pb-text);
  font-family: var(--pb-mono);
  font-size: 11px;
}

.plur1bus-app .pb-content {
  padding: 20px 24px 48px;
  display: flex;
  flex-direction: column;
  gap: 18px;
  min-width: 0;
}

/* Banners */
.plur1bus-app .pb-banner {
  padding: 11px 14px;
  border-radius: var(--pb-radius);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface-2);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}

.plur1bus-app .pb-banner-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.plur1bus-app .pb-banner.is-ok {
  border-color: color-mix(in srgb, var(--pb-ok) 42%, transparent);
  background: color-mix(in srgb, var(--pb-ok) 9%, var(--pb-surface));
}

.plur1bus-app .pb-banner.is-warn {
  border-color: color-mix(in srgb, var(--pb-warn) 45%, transparent);
  background: color-mix(in srgb, var(--pb-warn) 9%, var(--pb-surface));
}

.plur1bus-app .pb-banner.is-danger {
  border-color: color-mix(in srgb, var(--pb-danger) 48%, transparent);
  background: color-mix(in srgb, var(--pb-danger) 10%, var(--pb-surface));
}

.plur1bus-app .pb-banner.is-muted {
  border-color: var(--pb-border);
  background: var(--pb-surface-2);
  color: var(--pb-muted);
  font-size: 12.5px;
}

.plur1bus-app .pb-slug {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow-wrap: normal;
  vertical-align: bottom;
}

.plur1bus-app .pb-banner.is-info {
  border-color: color-mix(in srgb, var(--pb-info) 42%, transparent);
  background: color-mix(in srgb, var(--pb-info) 9%, var(--pb-surface));
}

.plur1bus-app .pb-pending-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0;
  padding: 6px 0 0;
  list-style: none;
  border-top: 1px solid var(--pb-border);
}

/* KPI Grid — balanced 3x2 on desktop/tablet, 2x3 on mobile (zero orphan card) */
.plur1bus-app .pb-kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.plur1bus-app .pb-kpi {
  padding: 14px 16px;
  border-radius: var(--pb-radius);
  border: 1px solid var(--pb-border);
  background: var(--pb-card);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.plur1bus-app .pb-kpi-label {
  font-size: 11.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--pb-muted);
}

.plur1bus-app .pb-kpi-value {
  font-size: 22px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--pb-text-strong);
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}

.plur1bus-app .pb-kpi-sub {
  font-size: 12px;
  color: var(--pb-muted);
}

/* Panels & Cards */
.plur1bus-app .pb-panel {
  padding: 18px;
  border-radius: var(--pb-radius);
  border: 1px solid var(--pb-border);
  background: var(--pb-surface);
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.plur1bus-app .pb-panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.plur1bus-app .pb-panel-title {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  color: var(--pb-text-strong);
  letter-spacing: -0.015em;
}

.plur1bus-app .pb-panel-desc {
  margin: 3px 0 0;
  font-size: 13px;
  color: var(--pb-muted);
  max-width: 78ch;
}

.plur1bus-app .pb-grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(310px, 1fr));
  gap: 14px;
  align-items: start;
}

.plur1bus-app .pb-grid-3 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 14px;
  align-items: start;
}

.plur1bus-app .pb-card {
  padding: 15px;
  border-radius: var(--pb-radius);
  border: 1px solid var(--pb-border);
  background: var(--pb-card);
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.plur1bus-app .pb-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.plur1bus-app .pb-card-title {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-muted { color: var(--pb-muted); font-size: 12.5px; }
.plur1bus-app .pb-text-sm { font-size: 12.5px; }

/* Definition Lists */
.plur1bus-app .pb-dl {
  display: grid;
  grid-template-columns: minmax(110px, auto) minmax(0, 1fr);
  gap: 6px 14px;
  margin: 0;
  font-size: 13px;
}
.plur1bus-app .pb-dl dt { color: var(--pb-muted); }
.plur1bus-app .pb-dl dd { margin: 0; color: var(--pb-text-strong); min-width: 0; overflow-wrap: anywhere; }

/* Badges */
.plur1bus-app .pb-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: var(--pb-radius-full);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface-2);
  color: var(--pb-text);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}

.plur1bus-app .pb-badge::before {
  content: "";
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex-shrink: 0;
}

.plur1bus-app .pb-badge.is-ok {
  color: var(--pb-ok);
  border-color: color-mix(in srgb, var(--pb-ok) 40%, transparent);
  background: color-mix(in srgb, var(--pb-ok) 12%, transparent);
}
.plur1bus-app .pb-badge.is-warn {
  color: var(--pb-warn);
  border-color: color-mix(in srgb, var(--pb-warn) 42%, transparent);
  background: color-mix(in srgb, var(--pb-warn) 12%, transparent);
}
.plur1bus-app .pb-badge.is-danger {
  color: var(--pb-danger);
  border-color: color-mix(in srgb, var(--pb-danger) 42%, transparent);
  background: color-mix(in srgb, var(--pb-danger) 12%, transparent);
}
.plur1bus-app .pb-badge.is-info {
  color: var(--pb-info);
  border-color: color-mix(in srgb, var(--pb-info) 42%, transparent);
  background: color-mix(in srgb, var(--pb-info) 12%, transparent);
}
.plur1bus-app .pb-badge.is-muted {
  color: var(--pb-muted);
}

.plur1bus-app .pb-pending-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  margin-left: 6px;
  border-radius: var(--pb-radius-full);
  border: 1px solid color-mix(in srgb, var(--pb-warn) 45%, transparent);
  background: color-mix(in srgb, var(--pb-warn) 14%, transparent);
  color: var(--pb-warn);
  font-size: 10.5px;
  font-weight: 650;
  vertical-align: middle;
}

/* Buttons — Clear 2026 Hierarchy (Neutral default, Accent primary, Danger outline) */
.plur1bus-app .pb-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 32px;
  padding: 5px 12px;
  border-radius: var(--pb-radius-xs);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface-2);
  color: var(--pb-text-strong);
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
}

.plur1bus-app .pb-btn:hover:not(:disabled) {
  background: var(--pb-hover);
  border-color: color-mix(in srgb, var(--pb-text) 35%, transparent);
}

.plur1bus-app .pb-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.plur1bus-app .pb-btn-primary {
  background: var(--pb-accent);
  border-color: var(--pb-accent);
  color: var(--pb-accent-fg);
}

.plur1bus-app .pb-btn-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--pb-accent) 88%, #ffffff);
  border-color: color-mix(in srgb, var(--pb-accent) 88%, #ffffff);
}

.plur1bus-app .pb-btn-danger {
  background: color-mix(in srgb, var(--pb-danger) 10%, transparent);
  border-color: color-mix(in srgb, var(--pb-danger) 45%, transparent);
  color: var(--pb-danger);
}

.plur1bus-app .pb-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--pb-danger) 18%, transparent);
  border-color: var(--pb-danger);
}

.plur1bus-app .pb-btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--pb-muted);
}

.plur1bus-app .pb-btn-ghost:hover:not(:disabled) {
  background: var(--pb-hover);
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-btn-sm {
  min-height: 28px;
  padding: 3px 9px;
  font-size: 12px;
}

/* Inputs, Selects, Sliders */
.plur1bus-app .pb-input,
.plur1bus-app .pb-select {
  width: 100%;
  min-width: 0;
  min-height: 34px;
  padding: 6px 10px;
  border-radius: var(--pb-radius-xs);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface-2);
  color: var(--pb-text-strong);
  font: inherit;
  font-size: 13px;
}

.plur1bus-app .pb-input:disabled,
.plur1bus-app .pb-select:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.plur1bus-app .pb-range {
  width: 100%;
  accent-color: var(--pb-accent);
  cursor: pointer;
}

/* Tactile Pill Switch */
.plur1bus-app .pb-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 40px;
  height: 22px;
  padding: 2px;
  border-radius: var(--pb-radius-full);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface-2);
  cursor: pointer;
  flex-shrink: 0;
  transition: background 150ms ease, border-color 150ms ease;
}

.plur1bus-app .pb-switch[aria-checked="true"] {
  background: color-mix(in srgb, var(--pb-ok) 80%, #000000);
  border-color: var(--pb-ok);
}

.plur1bus-app .pb-switch:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.plur1bus-app .pb-switch-thumb {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
  transition: transform 150ms ease;
}

.plur1bus-app .pb-switch[aria-checked="true"] .pb-switch-thumb {
  transform: translateX(18px);
}

/* Segmented Control */
.plur1bus-app .pb-segmented {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 2px;
  padding: 3px;
  border-radius: var(--pb-radius-xs);
  border: 1px solid var(--pb-border);
  background: var(--pb-bg);
}

.plur1bus-app .pb-seg-btn {
  padding: 4px 10px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--pb-muted);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}

.plur1bus-app .pb-seg-btn:hover:not(:disabled) {
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-seg-btn.is-active {
  background: var(--pb-surface-2);
  border-color: var(--pb-border-strong);
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-seg-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* Filter Toolbar & Tabs */
.plur1bus-app .pb-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.plur1bus-app .pb-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.plur1bus-app .pb-pill {
  padding: 5px 11px;
  border-radius: var(--pb-radius-full);
  border: 1px solid var(--pb-border);
  background: var(--pb-surface-2);
  color: var(--pb-text);
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.plur1bus-app .pb-pill:hover {
  border-color: var(--pb-border-strong);
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-pill.is-active {
  background: var(--pb-accent-soft);
  border-color: color-mix(in srgb, var(--pb-accent) 45%, transparent);
  color: var(--pb-text-strong);
  font-weight: 600;
}

/* Setting Rows inside Cards */
.plur1bus-app .pb-settings-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--pb-border);
}

.plur1bus-app .pb-setting-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.plur1bus-app .pb-setting-inline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.plur1bus-app .pb-setting-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-setting-help {
  font-size: 12px;
  color: var(--pb-muted);
  line-height: 1.4;
}

.plur1bus-app .pb-setting-control {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.plur1bus-app .pb-adv-drawer {
  margin-top: 4px;
  border-top: 1px dashed var(--pb-border);
  padding-top: 8px;
}

.plur1bus-app .pb-adv-drawer > summary {
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--pb-muted);
  padding: 2px 0;
  user-select: none;
}

.plur1bus-app .pb-adv-drawer > summary:hover {
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-adv-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 10px;
}

/* Searchable Model Combobox */
.plur1bus-app .pb-combo {
  position: relative;
  min-width: 0;
  flex: 1 1 auto;
}

.plur1bus-app .pb-combo-trigger {
  width: 100%;
  min-height: 34px;
  padding: 6px 10px;
  border-radius: var(--pb-radius-xs);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface-2);
  color: var(--pb-text-strong);
  font: inherit;
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  text-align: left;
  cursor: pointer;
}

.plur1bus-app .pb-combo-trigger:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.plur1bus-app .pb-combo-value {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.plur1bus-app .pb-combo-popover {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  min-width: 280px;
  z-index: 40;
  border-radius: var(--pb-radius-sm);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface);
  box-shadow: var(--pb-shadow);
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.plur1bus-app .pb-combo-list {
  max-height: 280px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.plur1bus-app .pb-combo-group {
  padding: 6px 8px 3px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--pb-muted);
}

.plur1bus-app .pb-combo-opt {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: var(--pb-radius-xs);
  background: transparent;
  color: var(--pb-text);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.plur1bus-app .pb-combo-opt:hover,
.plur1bus-app .pb-combo-opt.is-highlighted {
  background: var(--pb-hover);
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-combo-opt.is-selected {
  background: var(--pb-accent-soft);
  border-color: color-mix(in srgb, var(--pb-accent) 35%, transparent);
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-combo-opt-sub {
  font-family: var(--pb-mono);
  font-size: 11px;
  color: var(--pb-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Tables */
.plur1bus-app .pb-table-wrap {
  width: 100%;
  overflow-x: auto;
  border-radius: var(--pb-radius-sm);
  border: 1px solid var(--pb-border);
}

.plur1bus-app table.pb-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.plur1bus-app .pb-table th,
.plur1bus-app .pb-table td {
  padding: 9px 12px;
  border-bottom: 1px solid var(--pb-border);
  text-align: left;
  vertical-align: middle;
}

.plur1bus-app .pb-table tbody tr:last-child td,
.plur1bus-app .pb-table tbody tr:last-child th {
  border-bottom: 0;
}

.plur1bus-app .pb-table thead th {
  background: var(--pb-surface-2);
  color: var(--pb-muted);
  font-size: 11.5px;
  font-weight: 650;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  white-space: nowrap;
}

.plur1bus-app .pb-table tbody tr:hover {
  background: var(--pb-hover);
}

/* Progress Bar */
.plur1bus-app .pb-progress {
  width: 100%;
  height: 8px;
  border-radius: var(--pb-radius-full);
  background: var(--pb-surface-2);
  border: 1px solid var(--pb-border);
  overflow: hidden;
}

.plur1bus-app .pb-progress-fill {
  height: 100%;
  border-radius: var(--pb-radius-full);
  background: var(--pb-accent);
  transition: width 220ms ease;
}

.plur1bus-app .pb-progress-fill.is-ok { background: var(--pb-ok); }
.plur1bus-app .pb-progress-fill.is-warn { background: var(--pb-warn); }
.plur1bus-app .pb-progress-fill.is-danger { background: var(--pb-danger); }

/* Pipeline Stepper */
.plur1bus-app .pb-stepper {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
  list-style: none;
  margin: 0;
  padding: 0;
}

.plur1bus-app .pb-step {
  padding: 10px 12px;
  border-radius: var(--pb-radius-sm);
  border: 1px solid var(--pb-border);
  background: var(--pb-card);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.plur1bus-app .pb-step.is-complete {
  border-color: color-mix(in srgb, var(--pb-ok) 45%, transparent);
}
.plur1bus-app .pb-step.is-current {
  border-color: color-mix(in srgb, var(--pb-warn) 50%, transparent);
  background: color-mix(in srgb, var(--pb-warn) 7%, var(--pb-card));
}
.plur1bus-app .pb-step.is-failed {
  border-color: color-mix(in srgb, var(--pb-danger) 50%, transparent);
}

.plur1bus-app .pb-step-title {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--pb-text-strong);
}

/* Preformatted Skill Instructions */
.plur1bus-app .pb-pre {
  margin: 8px 0 0;
  padding: 10px 12px;
  border-radius: var(--pb-radius-xs);
  border: 1px solid var(--pb-border);
  background: var(--pb-bg);
  font-family: var(--pb-mono);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 280px;
  overflow-y: auto;
}

/* Modals (Confirm & Cmd+K) */
.plur1bus-app .pb-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(0, 0, 0, 0.56);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 10vh 16px 24px;
}

.plur1bus-app .pb-modal {
  width: 100%;
  max-width: 560px;
  border-radius: var(--pb-radius);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface);
  box-shadow: var(--pb-shadow);
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.plur1bus-app .pb-cmdk-results {
  max-height: 52vh;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.plur1bus-app .pb-cmdk-item {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: var(--pb-radius-xs);
  background: transparent;
  color: var(--pb-text);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.plur1bus-app .pb-cmdk-item:hover,
.plur1bus-app .pb-cmdk-item.is-active {
  background: var(--pb-accent-soft);
  border-color: color-mix(in srgb, var(--pb-accent) 35%, transparent);
  color: var(--pb-text-strong);
}

/* Toasts */
.plur1bus-app .pb-toasts {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 70;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: min(400px, calc(100vw - 32px));
  pointer-events: none;
}

.plur1bus-app .pb-toast {
  pointer-events: auto;
  padding: 11px 14px;
  border-radius: var(--pb-radius-sm);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface);
  color: var(--pb-text-strong);
  box-shadow: var(--pb-shadow);
  font-size: 13px;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.plur1bus-app .pb-toast.is-ok { border-left: 3px solid var(--pb-ok); }
.plur1bus-app .pb-toast.is-warn { border-left: 3px solid var(--pb-warn); }
.plur1bus-app .pb-toast.is-danger { border-left: 3px solid var(--pb-danger); }

/* Empty / Loading states */
.plur1bus-app .pb-empty {
  padding: 24px 16px;
  border-radius: var(--pb-radius-sm);
  border: 1px dashed var(--pb-border-strong);
  text-align: center;
  color: var(--pb-muted);
  font-size: 13px;
}

.plur1bus-app .pb-choice-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  list-style: none;
  margin: 0;
  padding: 0;
}

.plur1bus-app .pb-choice-item {
  padding: 10px 12px;
  border-radius: var(--pb-radius-sm);
  border: 1px solid var(--pb-border);
  background: var(--pb-surface-2);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.plur1bus-app .pb-choice-item.is-current {
  border-color: color-mix(in srgb, var(--pb-ok) 48%, transparent);
  background: color-mix(in srgb, var(--pb-ok) 7%, var(--pb-surface-2));
}

.plur1bus-app .pb-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.plur1bus-app .pb-checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--pb-text);
  cursor: pointer;
}

/* Live Auto-Reload Control Bar */
@keyframes pb-pulse-ring {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--pb-ok) 55%, transparent); }
  70% { box-shadow: 0 0 0 6px transparent; }
  100% { box-shadow: 0 0 0 0 transparent; }
}

@keyframes pb-pipe-flow {
  from { stroke-dashoffset: 24; }
  to { stroke-dashoffset: 0; }
}

.plur1bus-app .pb-live-bar {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 9px;
  border-radius: var(--pb-radius-sm);
  border: 1px solid var(--pb-border);
  background: var(--pb-surface-2);
  font-size: 12px;
  max-width: 100%;
  flex-wrap: wrap;
}

.plur1bus-app .pb-live-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--pb-radius-full);
  flex-shrink: 0;
  background: var(--pb-ok);
  animation: pb-pulse-ring 2.2s ease-out infinite;
}

.plur1bus-app .pb-live-dot.is-fetching {
  background: var(--pb-info);
  animation: pb-pulse-ring 0.9s ease-out infinite;
}

.plur1bus-app .pb-live-dot.is-paused {
  background: var(--pb-warn);
  animation: none;
}

.plur1bus-app .pb-live-select {
  border: 1px solid var(--pb-border-strong);
  border-radius: var(--pb-radius-xs);
  background: var(--pb-surface);
  color: var(--pb-text-strong);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  padding: 2px 6px;
  cursor: pointer;
}

.plur1bus-app .pb-live-elapsed {
  color: var(--pb-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* KPI Sparklines & Title Row */
.plur1bus-app .pb-kpi-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.plur1bus-app .pb-kpi-main {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 10px;
}

.plur1bus-app .pb-sparkline {
  width: 96px;
  height: 26px;
  flex-shrink: 0;
  display: block;
  overflow: visible;
}

/* Bento Analytics Layout & Interactive SVG Charts */
.plur1bus-app .pb-bento-2 {
  display: grid;
  grid-template-columns: minmax(0, 0.95fr) minmax(0, 1.35fr);
  gap: 16px;
  align-items: stretch;
}

.plur1bus-app .pb-chart-box {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.plur1bus-app .pb-svg-scroll {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  border-radius: var(--pb-radius-sm);
}

.plur1bus-app .pb-svg {
  width: 100%;
  height: auto;
  display: block;
}

.plur1bus-app .pb-pipeline-svg {
  min-width: 680px;
}

.plur1bus-app .pb-svg-mono {
  font-family: var(--pb-mono);
}

.plur1bus-app .pb-svg-num {
  font-variant-numeric: tabular-nums;
}

.plur1bus-app .pb-pipe-edge.is-active {
  stroke-dasharray: 6 6;
  animation: pb-pipe-flow 1.4s linear infinite;
}

.plur1bus-app .pb-pipe-node {
  cursor: pointer;
}

.plur1bus-app .pb-pipe-node:hover .pb-pipe-box,
.plur1bus-app .pb-pipe-node:focus-visible .pb-pipe-box {
  fill: var(--pb-surface-2);
  stroke-width: 2.4;
}

.plur1bus-app .pb-pipe-dot-pulse {
  transform-box: fill-box;
  transform-origin: center;
  animation: pb-pulse-ring 1.8s ease-out infinite;
}

.plur1bus-app .pb-donut-layout {
  display: grid;
  grid-template-columns: 164px minmax(0, 1fr);
  gap: 16px;
  align-items: center;
}

.plur1bus-app .pb-donut-svg {
  width: 164px;
  max-width: 100%;
  margin: 0 auto;
}

.plur1bus-app .pb-donut-arc {
  cursor: pointer;
  transition: opacity 140ms ease, stroke-width 140ms ease;
}

.plur1bus-app .pb-donut-arc:hover,
.plur1bus-app .pb-donut-arc:focus-visible {
  opacity: 0.86;
  stroke-width: 21;
}

.plur1bus-app .pb-donut-legend {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.plur1bus-app .pb-legend-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 9px;
  border-radius: var(--pb-radius-xs);
  border: 1px solid var(--pb-border);
  background: var(--pb-card);
  color: var(--pb-text);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease;
}

.plur1bus-app .pb-legend-btn:hover,
.plur1bus-app .pb-legend-btn:focus-visible {
  border-color: var(--pb-accent);
  background: var(--pb-hover);
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-legend-swatch {
  width: 10px;
  height: 10px;
  border-radius: 3px;
  flex-shrink: 0;
}

.plur1bus-app .pb-legend-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plur1bus-app .pb-legend-count {
  font-weight: 650;
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-bar-row {
  cursor: pointer;
}

.plur1bus-app .pb-bar-row:hover .pb-bar-fill,
.plur1bus-app .pb-bar-row:focus-visible .pb-bar-fill {
  opacity: 0.85;
}

.plur1bus-app .pb-gauge-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(136px, 1fr));
  gap: 10px;
}

.plur1bus-app .pb-gauge-card {
  padding: 10px 8px;
  border-radius: var(--pb-radius-sm);
  border: 1px solid var(--pb-border);
  background: var(--pb-card);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  cursor: default;
  transition: border-color 120ms ease;
}

.plur1bus-app .pb-gauge-card:hover,
.plur1bus-app .pb-gauge-card:focus-visible {
  border-color: var(--pb-border-strong);
}

.plur1bus-app .pb-gauge-svg {
  width: 132px;
  max-width: 100%;
}

.plur1bus-app .pb-gauge-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--pb-text-strong);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.plur1bus-app .pb-chart-tooltip {
  min-height: 28px;
  padding: 6px 10px;
  border-radius: var(--pb-radius-xs);
  border: 1px solid var(--pb-border);
  background: var(--pb-surface-2);
  font-size: 12px;
  color: var(--pb-text);
  line-height: 1.4;
}

/* Sortable Table Header Buttons */
.plur1bus-app .pb-sort-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-transform: inherit;
  letter-spacing: inherit;
  cursor: pointer;
}

.plur1bus-app .pb-sort-btn:hover {
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-sort-btn.is-active {
  color: var(--pb-accent);
}

/* Accessible ? Help / Info Popover */
.plur1bus-app .pb-title-with-help {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.plur1bus-app .pb-help-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  vertical-align: middle;
}

.plur1bus-app .pb-help-tip {
  width: 18px;
  height: 18px;
  padding: 0;
  border-radius: var(--pb-radius-full);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface-2);
  color: var(--pb-muted);
  font-family: var(--pb-font);
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: border-color 120ms ease, color 120ms ease, background 120ms ease;
}

.plur1bus-app .pb-help-tip:hover,
.plur1bus-app .pb-help-tip:focus-visible,
.plur1bus-app .pb-help-wrap.is-open .pb-help-tip {
  border-color: var(--pb-accent);
  color: var(--pb-text-strong);
  background: var(--pb-accent-soft);
}

.plur1bus-app .pb-help-popover {
  display: none;
  position: absolute;
  top: calc(100% + 8px);
  left: 0;
  z-index: 55;
  width: 280px;
  max-width: min(290px, calc(100vw - 32px));
  padding: 11px 12px;
  border-radius: var(--pb-radius-sm);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface);
  color: var(--pb-text);
  box-shadow: var(--pb-shadow);
  font-size: 12.5px;
  font-weight: 400;
  line-height: 1.45;
  text-transform: none;
  letter-spacing: normal;
  white-space: normal;
  text-align: left;
  flex-direction: column;
  gap: 6px;
}

.plur1bus-app .pb-help-wrap.is-align-right .pb-help-popover {
  left: auto;
  right: 0;
}

.plur1bus-app .pb-help-wrap:hover .pb-help-popover,
.plur1bus-app .pb-help-wrap:focus-within .pb-help-popover,
.plur1bus-app .pb-help-wrap.is-open .pb-help-popover {
  display: flex;
}

.plur1bus-app .pb-help-title {
  font-size: 12.5px;
  font-weight: 650;
  color: var(--pb-text-strong);
}

.plur1bus-app .pb-help-body {
  color: var(--pb-text);
}

.plur1bus-app .pb-help-effect {
  margin-top: 2px;
  padding: 4px 7px;
  border-radius: var(--pb-radius-xs);
  border: 1px solid color-mix(in srgb, var(--pb-info) 35%, transparent);
  background: color-mix(in srgb, var(--pb-info) 10%, var(--pb-surface-2));
  color: var(--pb-text-strong);
  font-size: 11.5px;
  line-height: 1.35;
}

/* Responsive (Narrow desktop / tablet / mobile down to 375px) */
@media (max-width: 960px) {
  .plur1bus-app .pb-shell {
    grid-template-columns: 1fr;
  }
  .plur1bus-app .pb-bento-2 {
    grid-template-columns: 1fr;
  }
  .plur1bus-app .pb-sidebar {
    position: static;
    height: auto;
    border-right: 0;
    border-bottom: 1px solid var(--pb-border);
    padding: 12px 14px;
    gap: 10px;
  }
  .plur1bus-app .pb-nav {
    flex-direction: row;
    overflow-x: auto;
    padding-bottom: 2px;
    gap: 6px;
  }
  .plur1bus-app .pb-nav-btn {
    width: auto;
    flex-shrink: 0;
    padding: 7px 11px;
  }
  .plur1bus-app .pb-sidebar-footer {
    margin-top: 0;
    padding-top: 8px;
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
  }
  .plur1bus-app .pb-topbar {
    padding: 10px 14px;
  }
  .plur1bus-app .pb-content {
    padding: 14px 14px 36px;
  }
}

@media (max-width: 640px) {
  .plur1bus-app .pb-kpi-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .plur1bus-app .pb-help-popover {
    position: fixed;
    left: 14px;
    right: 14px;
    bottom: 14px;
    top: auto;
    width: auto;
    max-width: none;
  }
  .plur1bus-app .pb-help-wrap.is-align-right .pb-help-popover {
    left: 14px;
    right: 14px;
  }
}

@media (max-width: 520px) {
  .plur1bus-app .pb-grid-2,
  .plur1bus-app .pb-grid-3 {
    grid-template-columns: 1fr;
  }
  .plur1bus-app .pb-donut-layout {
    grid-template-columns: 1fr;
  }
  .plur1bus-app .pb-sparkline {
    width: 64px;
    height: 22px;
  }
  .plur1bus-app .pb-dl {
    grid-template-columns: 1fr;
    gap: 2px;
  }
  .plur1bus-app .pb-combo-popover {
    min-width: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .plur1bus-app *, .plur1bus-app *::before, .plur1bus-app *::after {
    animation: none !important;
    transition: none !important;
  }
}

/* PLUR1BUS Experience */
.plur1bus-app .pb-exp-levels {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px;
}

.plur1bus-app .pb-exp-level {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  padding: 11px 12px;
  text-align: left;
  font: inherit;
  color: inherit;
  cursor: pointer;
  border-radius: var(--pb-radius);
  border: 1px solid var(--pb-border);
  background: var(--pb-surface);
}

.plur1bus-app .pb-exp-level:hover:not(:disabled) { border-color: var(--pb-border-strong); }
.plur1bus-app .pb-exp-level:disabled { cursor: not-allowed; opacity: 0.7; }
.plur1bus-app .pb-exp-level.is-active { border-color: var(--pb-ok); background: color-mix(in srgb, var(--pb-ok) 8%, var(--pb-surface)); }
.plur1bus-app .pb-exp-level.is-effective { border-color: var(--pb-info); }
.plur1bus-app .pb-exp-level.is-picked { outline: 2px solid var(--pb-info); outline-offset: 1px; }
.plur1bus-app .pb-exp-level-name { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-weight: 650; color: var(--pb-text-strong); }
.plur1bus-app .pb-exp-level-tagline { font-size: 12.5px; color: var(--pb-muted); }
.plur1bus-app .pb-exp-level-meta { display: flex; flex-wrap: wrap; gap: 6px; }
.plur1bus-app .pb-exp-level-req { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.plur1bus-app .pb-exp-preview { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: var(--pb-radius); border: 1px dashed var(--pb-border-strong); }
.plur1bus-app .pb-exp-preview-group { display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
.plur1bus-app .pb-exp-list { margin: 0; padding-left: 18px; font-size: 12.5px; }
.plur1bus-app .pb-exp-agents { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }

/* Local instance card (7.27.0) */
.plur1bus-app .pb-chip-row { display: flex; flex-wrap: wrap; gap: 4px; }
.plur1bus-app .pb-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--pb-radius-full);
  border: 1px solid var(--pb-border-strong);
  background: var(--pb-surface-2);
  color: var(--pb-text);
  font-size: 11.5px;
  white-space: nowrap;
}
.plur1bus-app .pb-chip-note { color: var(--pb-muted); margin-left: 3px; }

/* Media card: blocks inside a group (an endpoint with its rows, the re-embedding target) keep room between their lines */
.plur1bus-app .pb-stack { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.plur1bus-app [data-media-endpoint] { padding: 10px 0; border-top: 1px solid var(--pb-border); }
.plur1bus-app [data-media-group] .pb-select { max-width: 100%; }
/* One column on a narrow screen: a value and the next label must not run together */
@media (max-width: 520px) {
  .plur1bus-app .pb-dl[data-media-state] dd,
  .plur1bus-app .pb-dl[data-media-reembed] dd,
  .plur1bus-app .pb-dl[data-media-result-details] dd { margin-bottom: 8px; }
  .plur1bus-app .pb-dl[data-media-state] dd:last-child,
  .plur1bus-app .pb-dl[data-media-reembed] dd:last-child,
  .plur1bus-app .pb-dl[data-media-result-details] dd:last-child { margin-bottom: 0; }
}
`;

export function injectNativeStyles(doc = typeof document !== "undefined" ? document : null) {
  if (!doc?.head) return () => {};
  let style = doc.getElementById(STYLE_ELEMENT_ID);
  let refCount = Number(style?.dataset?.refCount || 0);
  if (!style) {
    style = doc.createElement("style");
    style.id = STYLE_ELEMENT_ID;
    style.textContent = NATIVE_STYLES;
    doc.head.appendChild(style);
  }
  style.dataset.refCount = String(refCount + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const el = doc.getElementById(STYLE_ELEMENT_ID);
    if (!el) return;
    const next = Math.max(0, Number(el.dataset?.refCount || 1) - 1);
    if (next === 0) el.remove();
    else el.dataset.refCount = String(next);
  };
}
