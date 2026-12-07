import {
  CONTROL_UI_ACTION_FIELD,
  CONTROL_UI_FORM_TOKEN_FIELD,
  CAPTURE_CHUNKING_CHOICES,
  RERANKER_CHOICES,
  readFormBody,
  writeResultText,
} from "./control-ui-write.js";

export const CONTROL_UI_GATEWAY_METHOD = "plur1bus.control.status";
export const CONTROL_UI_JEV_KEY_METHOD = "plur1bus.control.jevKey";
import { randomBytes } from "node:crypto";
import { groupModelChoices } from "../featureModels.js";

export const CONTROL_UI_PATH = "/plugins/memory-lancedb-namespaced/control";

const ACTIVE_REEMBEDDING_STATES = new Set(["running", "validating", "switching", "rolling_back"]);
const ACTIVE_MODEL_PREPARATION_STATES = new Set(["downloading", "validating"]);
const ACTIVE_REEMBEDDING_REFRESH_SECONDS = 5;

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function setHeaders(response, contentType = "text/html; charset=utf-8", { allowForms = false, nonce = "", connectSrc = "" } = {}) {
  response.setHeader("cache-control", "no-store, max-age=0");
  response.setHeader("content-type", contentType);
  // form-action stays 'none' while the tab is read-only, so a page that cannot
  // change anything also cannot be made to post anywhere. The host embeds the
  // tab in an iframe sandboxed with allow-scripts only, which blocks native
  // form submission; a writable page therefore carries one nonce-bound script
  // that posts the form with fetch, and connect-src names exactly this host.
  const scriptSrc = nonce ? `script-src 'nonce-${nonce}'; ` : "";
  const connect = connectSrc ? `connect-src ${connectSrc}; ` : "";
  response.setHeader(
    "content-security-policy",
    `default-src 'none'; style-src 'unsafe-inline'; ${scriptSrc}${connect}frame-ancestors 'self'; base-uri 'none'; form-action ${allowForms ? "'self'" : "'none'"}`,
  );
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "SAMEORIGIN");
}

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function safeText(value, fallback = "—") {
  if (typeof value === "string" && value) return escapeHtml(value);
  if (typeof value === "number" && Number.isFinite(value)) return escapeHtml(String(value));
  return fallback;
}

function renderModelOptions(models, selected, { permissions = false } = {}) {
  return groupModelChoices(models).map((group) => `<optgroup label="${escapeHtml(group.label)}">`
    + group.models.map((model) => {
      const name = model.catalogName || model.label || model.id;
      const alias = model.alias || (model.label && model.label !== model.id && model.label !== name ? model.label : "");
      const label = `${name}${name === model.id ? "" : ` · ${model.id}`}${alias && alias !== name ? ` · ${alias}` : ""}`;
      return `<option value="${escapeHtml(model.id)}"${model.id === selected ? " selected" : ""}>${escapeHtml(label)}${permissions && model.requiresPermission ? " †" : ""}</option>`;
    }).join("") + "</optgroup>").join("");
}

function safeInteger(value, fallback = null) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function formatBytes(value) {
  const bytes = safeInteger(value);
  if (bytes === null) return "not available";
  if (bytes < 1000) return `${bytes.toLocaleString("en-US")} B`;
  // Operators read "9.3 GB", not "9,300,000,000 B"; the exact count stays in the tooltip.
  const units = ["kB", "MB", "GB", "TB"];
  let scaled = bytes; let unit = -1;
  while (scaled >= 1000 && unit < units.length - 1) { scaled /= 1000; unit += 1; }
  return `<span title="${bytes.toLocaleString("en-US")} B">${scaled.toLocaleString("en-US", { maximumFractionDigits: scaled >= 100 ? 0 : 1 })} ${units[unit]}</span>`;
}

// The health snapshot is served from a cache that refreshes behind the page,
// so the reader needs to know how old the numbers are.
function describeObservedAge(observedAt, nowMs) {
  const at = safeInteger(observedAt);
  if (at === null || at === 0) return "not observed yet";
  const seconds = Math.max(0, Math.round((nowMs - at) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min ago`;
}

function activeReembeddingRefreshSeconds(workflow) {
  const migration = asObject(asObject(workflow).migration);
  return ACTIVE_REEMBEDDING_STATES.has(migration.state)
    ? ACTIVE_REEMBEDDING_REFRESH_SECONDS
    : null;
}

function dashboardRefreshSeconds(status) {
  if (ACTIVE_MODEL_PREPARATION_STATES.has(asObject(status.modelPreparation).state)
    || asArray(asObject(status.reminderDecision).models).some(model =>
      ACTIVE_MODEL_PREPARATION_STATES.has(model.state) || ["starting", "restarting"].includes(model.runtimeState))) {
    return ACTIVE_REEMBEDDING_REFRESH_SECONDS;
  }
  return activeReembeddingRefreshSeconds(status.reembeddingWorkflow);
}

function stateName(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : "unknown";
}

const EDIT_CELL_RE = /^[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9*-]{1,64}$/;
const VIEW_AGENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Above this many agents the matrix gives each column ~100px and every select
// shrinks to its arrow. One agent per view then, chosen by ?agent=.
const MATRIX_MAX_COLUMNS = 4;
// A reload that has not landed after this long is not slow, it failed.
const PENDING_STALE_MS = 3 * 60_000;

function writeContext(value) {
  const context = asObject(value);
  const mode = context.mode === "reranker" || context.mode === "all" ? context.mode : "off";
  return {
    mode,
    reranker: mode !== "off",
    embedding: mode === "all",
    // Skill approval changes what an agent does; full write surface only.
    skills: mode === "all",
    token: typeof context.token === "string" ? context.token : "",
    result: typeof context.result === "string" ? context.result : "",
    keyConfigured: context.keyConfigured === true,
    // "<agent>.<task>" from ?edit=: the one collapsed matrix cell to render as a select.
    edit: mode === "all" && typeof context.edit === "string" && EDIT_CELL_RE.test(context.edit) ? context.edit : "",
    nonce: typeof context.nonce === "string" && /^[A-Za-z0-9+/=_-]{16,64}$/.test(context.nonce) ? context.nonce : "",
    // Compaction buttons are part of the full write surface only.
    compaction: mode === "all" && context.compaction && typeof context.compaction === "object"
      ? context.compaction
      : null,
  };
}

function formStart(write, action) {
  return `<form class="switch-form" method="post" action="${CONTROL_UI_PATH}">`
    + `<input type="hidden" name="${CONTROL_UI_FORM_TOKEN_FIELD}" value="${escapeHtml(write.token)}">`
    + `<input type="hidden" name="${CONTROL_UI_ACTION_FIELD}" value="${escapeHtml(action)}">`;
}

// Saved but not yet running: the file is ahead of this plugin instance.
function pendingContext(status, nowMs) {
  const pending = asObject(status.pending);
  const ids = new Set(asArray(pending.ids).filter((id) => typeof id === "string"));
  const savedAt = safeInteger(pending.savedAt);
  const stale = savedAt !== null && nowMs - savedAt > PENDING_STALE_MS;
  return { status: typeof pending.status === "string" ? pending.status : "unknown", ids, count: ids.size, savedAt, stale };
}

function pendingMark(pending, id) {
  return pending.ids.has(id) ? '<span class="pending-mark" title="Saved, not yet running">pending</span>' : "";
}

function renderPendingNotice(pending, nowMs) {
  if (pending.status === "unreadable") {
    return `<div class="notice notice-pending">${renderBadge("attention")} The config file could not be read, so this page cannot tell whether a saved change is already running.</div>`;
  }
  if (!pending.count) return "";
  const age = pending.savedAt ? describeObservedAge(pending.savedAt, nowMs) : "just now";
  const what = `${pending.count} saved change${pending.count === 1 ? "" : "s"}`;
  return `<div class="notice notice-pending">${renderBadge(pending.stale ? "attention" : "current")} <strong>${escapeHtml(what)} not yet running.</strong> `
    + (pending.stale
      ? `Saved ${escapeHtml(age)}; a plugin reload normally lands within a minute, so this one probably failed — restart the gateway to apply it. `
      : `Saved ${escapeHtml(age)}; the plugin reload takes about a minute. `)
    + `Until then every value below is the one actually running, and the changed ones are marked <span class="pending-mark">pending</span>.</div>`;
}

function renderResultBanner(write) {
  const text = writeResultText(write.result);
  if (!text) return "";
  const ok = write.result.startsWith("denied_") || write.result === "failed" ? "attention" : "complete";
  return `<div class="notice notice-result" role="status">${renderBadge(ok)} ${escapeHtml(text)}</div>`;
}

// The dashboard names the choice the running configuration expresses, so the
// active option can be marked without reading the config file itself.
function activeRerankerChoiceFromProviders(providers) {
  const reranker = asObject(asObject(providers).reranker);
  if (!reranker.provider) return "disabled";
  const match = RERANKER_CHOICES.find((choice) => (
    choice.provider === reranker.provider
    && (choice.model === null || choice.model === reranker.model)
  ));
  return match ? match.id : null;
}

function renderRerankerSwitch(write, providers) {
  if (!write.reranker) return "";
  const active = activeRerankerChoiceFromProviders(providers);
  const options = RERANKER_CHOICES.map((choice) => {
    const current = choice.id === active;
    const blocked = choice.needsKey && !write.keyConfigured;
    const label = `<span class="switch-label">${escapeHtml(choice.label)}</span><span class="switch-detail">${escapeHtml(choice.detail)}</span>`;
    if (current) return `<li class="switch-option is-current">${label}${renderBadge("current")}</li>`;
    if (blocked) {
      return `<li class="switch-option">${label}<span class="hint">Needs a key first</span></li>`;
    }
    return `<li class="switch-option">${label}`
      + `${formStart(write, "reranker.set")}`
      + `<input type="hidden" name="choice" value="${escapeHtml(choice.id)}">`
      + `<button type="submit">Switch</button></form></li>`;
  }).join("");
  return `<ul class="switch-list">${options}</ul>`;
}

function renderBadge(value) {
  const state = stateName(value);
  return `<span class="badge badge-${escapeHtml(state)}">${escapeHtml(state.replaceAll("_", " "))}</span>`;
}

function renderCountList(values, emptyMessage, { zeroHint = "", allowUnknown = false } = {}) {
  const valid = asArray(values).filter((entry) => asObject(entry) && (
    safeInteger(entry?.cards) !== null || (allowUnknown && entry?.cards === null)
  ));
  const entries = valid.map((entry) => `<li><code>${safeText(entry.id)}</code><strong>${entry.cards === null ? "Unavailable" : safeInteger(entry.cards)}</strong></li>`);
  if (entries.length === 0) return `<p class="empty">${escapeHtml(emptyMessage)}</p>`;
  // Partitions that exist but hold nothing look like a broken counter; say
  // what the zeros mean instead of leaving the reader to guess.
  const allZero = zeroHint && valid.every((entry) => safeInteger(entry.cards) === 0);
  return `<ul class="count-list">${entries.join("")}</ul>${allZero ? `<p class="hint">${escapeHtml(zeroHint)}</p>` : ""}`;
}

// One "Compact" button behind each private partition. Only the full write
// surface renders it; the runner refuses ids the health scan did not list,
// so the form can only name what this very list shows.
function renderCompactionControl(id, write) {
  const status = asObject(write.compaction);
  const state = asObject(asObject(status.byPartition)[id]);
  const running = state.status === "running";
  const busy = typeof status.active === "string" && status.active.length > 0;
  let note = "";
  if (state.status === "done") note = `<span class="row-note">${escapeHtml(typeof state.summary === "string" && state.summary ? state.summary : "compacted")}</span>`;
  else if (state.status === "failed") note = `<span class="row-note">${renderBadge("attention")} compaction failed</span>`;
  const button = running
    ? `<button type="button" disabled aria-busy="true">compacting…</button>`
    : `<button type="submit"${busy ? " disabled" : ""}>Compact</button>`;
  return `<form class="row-form" method="post" action="${CONTROL_UI_PATH}">`
    + `<input type="hidden" name="${CONTROL_UI_FORM_TOKEN_FIELD}" value="${escapeHtml(write.token)}">`
    + `<input type="hidden" name="${CONTROL_UI_ACTION_FIELD}" value="compaction.start">`
    + `<input type="hidden" name="partition" value="${escapeHtml(id)}">`
    + `${button}</form>${note}`;
}

function renderPartitionList(values, emptyMessage, write = writeContext(null)) {
  if (!write.compaction) return renderCountList(values, emptyMessage);
  const entries = asArray(values)
    .filter((entry) => asObject(entry) && safeInteger(entry?.cards) !== null && typeof entry?.id === "string")
    .map((entry) => `<li><code>${safeText(entry.id)}</code><span class="row-tail"><strong>${safeInteger(entry.cards)}</strong>${renderCompactionControl(entry.id, write)}</span></li>`);
  return entries.length > 0 ? `<ul class="count-list">${entries.join("")}</ul>` : `<p class="empty">${escapeHtml(emptyMessage)}</p>`;
}

// Reranking is the one provider choice a reader cannot infer from anywhere else
// on this page: the feature card only says on or off, and Credential Readiness
// only says whether a key exists. Without this the operator cannot tell whether
// recall is being reordered by Cohere, by JinaAI, or by the local fallback.
function renderRerankerCard(providers, features, write = writeContext(null)) {
  const reranker = asObject(providers).reranker;
  const state = asObject(asObject(features).reranker);
  // The provider values are the ones the config schema accepts. An earlier
  // version of this card offered "jina" as a provider, which the schema
  // rejects: the Jina reranker is a local model, selected through
  // reranker.local.model with provider local-transformers.
  const guidance = `<p><code>reranker.provider</code> takes <code>local-transformers</code>, <code>cohere</code> or <code>disabled</code>. For a local reranker, <code>reranker.local.model</code> picks the model: <code>${escapeHtml(RERANKER_CHOICES[1].model)}</code> for JinaAI or <code>${escapeHtml(RERANKER_CHOICES[0].model)}</code> for BGE. Both run locally and need no key. <code>cohere</code> reads its key from <code>reranker.apiKey</code> or <code>reranker.apiKeyEnv</code>.</p>`;
  // With the switch list rendered the card carries four options and needs the
  // full row; as a status card it sits fine in the three-column grid.
  const cardClass = write.reranker ? "card card-wide" : "card";
  if (!reranker) {
    return `<article class="${cardClass}"><h3>Reranking</h3><p>No reranker is active. Recall returns candidates in raw similarity order.</p>
${guidance}${renderRerankerSwitch(write, providers)}</article>`;
  }
  const provider = asObject(reranker);
  const blocked = state.configured === true && state.effective === false;
  const note = blocked
    ? `<p>Switched on but held back: <code>${safeText(state.reason)}</code>. Recall falls back to raw similarity order until the runtime is available.</p>`
    : "";
  return `<article class="${cardClass}"><h3>Reranking</h3><dl><dt>Provider</dt><dd>${safeText(provider.provider)}</dd><dt>Model</dt><dd>${safeText(provider.model)}</dd>${
    provider.revision ? `<dt>Revision</dt><dd><code>${safeText(provider.revision)}</code></dd>` : ""
  }</dl>${note}
${write.reranker ? "" : guidance}${renderRerankerSwitch(write, providers)}</article>`;
}

// The scan records the first failure as {component, code}; the code alone is
// an identifier, not an explanation, and it sits in a card far from the badge.
const HEALTH_REASONS = Object.freeze({
  "lancedb:partition_count_failed": "A partition could not be counted — usually a cold or busy LanceDB right after a plugin reload. The card counts below may be incomplete.",
  "lancedb:partition_list_failed": "A partition directory could not be listed. Stores that were not read are missing from the counts.",
  "storage:storage_measure_failed": "The size measurement did not finish, so Storage is a lower bound.",
  "health:partition_id_unsupported": "A partition name does not match the supported id format and was skipped.",
  "health:partition_limit_reached": "The scan stopped at its partition limit; agents beyond it are not counted.",
  "health:health_scan_failed": "The health scan itself failed. The numbers below are from the last successful run, or missing.",
  "health:health_unavailable": "No health snapshot has been taken yet — right after a gateway start the first scan is still running.",
});

function healthExplanation(health, nowMs) {
  const lastError = asObject(health.lastError);
  const parts = [];
  if (lastError.component && lastError.code) {
    const key = `${lastError.component}:${lastError.code}`;
    parts.push(HEALTH_REASONS[key] || `The scan reported ${escapeHtml(key)}.`);
    const observedAt = safeInteger(health.observedAt);
    // A failed snapshot is retried sooner than a good one, so say when.
    if (observedAt) parts.push(`Observed ${escapeHtml(describeObservedAge(observedAt, nowMs))}; the next scan runs within the minute.`);
  }
  // Only worth saying when a number is actually shown; without one the
  // missing snapshot above already explains everything.
  if (health.storage?.complete === false && safeInteger(health.storage?.bytes) !== null) {
    parts.push("The size scan was incomplete, so <strong>Storage</strong> is a lower bound, not the full figure.");
  }
  return parts.length ? `<p class="health-reason">${parts.join(" ")}</p>` : "";
}

// 7.18.0: What the LanceDB scan cannot see — LLM calls that keep failing and
// gateway log signals for lost replies or a wedged gateway. Counts only.
const LLM_HINT_TEXT = Object.freeze({
  unavailable: "model or runtime unavailable",
  "authority-expired": "turn authority already expired",
  denied: "denied by policy",
  auth: "authentication",
  timeout: "timeout",
  aborted: "aborted",
  "host-timeout": "host timeout",
  "rate-limited": "rate limited",
  quota: "quota",
  network: "network",
  "server-error": "provider server error",
  "request-rejected": "request rejected",
});

function renderAge(at, nowMs) {
  const value = safeInteger(at);
  if (!value) return "—";
  return `<time datetime="${escapeHtml(new Date(value).toISOString())}">${escapeHtml(describeObservedAge(value, nowMs))}</time>`;
}

function renderHealthWatch(value, nowMs = Date.now()) {
  const watch = asObject(value);
  const llm = asObject(watch.llm);
  const gateway = asObject(watch.gateway);
  const failures = asArray(llm.failures).map((row) => {
    const entry = asObject(row);
    const hint = typeof entry.hint === "string" ? entry.hint : "unknown";
    return `<tr><td><code>${safeText(entry.feature)}</code></td><td>${entry.agentId ? `<code>${safeText(entry.agentId)}</code>` : "—"}</td><td>${escapeHtml(LLM_HINT_TEXT[hint] || hint)}</td><td>${safeInteger(entry.count, 0)}</td><td>${renderAge(entry.lastAt, nowMs)}</td></tr>`;
  }).join("");
  const signals = asArray(gateway.signals).map((row) => {
    const entry = asObject(row);
    return `<tr><td>${safeText(entry.label)}</td><td>${safeInteger(entry.count, 0)}</td><td>${renderAge(entry.lastAt, nowMs)}</td><td>${renderBadge(entry.state)}</td></tr>`;
  }).join("");
  // Only when a read was attempted and failed; with the watch off or no scan
  // yet, the badge alone says "unavailable".
  const unreadable = gateway.attempted === true && gateway.readable !== true
    ? `<p class="health-reason">The gateway log could not be read here (set <code>healthWatch.gatewayLogDir</code> if OpenClaw logs somewhere else), so these signals are unknown.</p>`
    : "";
  return `<div class="grid grid-2">
<article class="card"><div class="section-heading"><h3 id="health-watch-llm-title">LLM failures (24 h)</h3>${renderBadge(llm.state)}</div><p>Background LLM calls this plugin made inside the gateway process (not separate feature-cron processes) that failed since the gateway started, at most the last 24 hours. Degraded when one feature fails the same way three times — timeouts under load excepted.</p>
<div class="table-wrap"><table><thead><tr><th scope="col">Feature</th><th scope="col">Agent</th><th scope="col">Cause</th><th scope="col">Count</th><th scope="col">Last</th></tr></thead><tbody>${failures || "<tr><td colspan=\"5\">No failed LLM calls recorded.</td></tr>"}</tbody></table></div></article>
<article class="card"><div class="section-heading"><h3 id="health-watch-gateway-title">Gateway signals (24 h)</h3>${renderBadge(gateway.state)}</div><p>Counted from the OpenClaw gateway log (tail of today and yesterday, refreshed at most once a minute). An agent database cleanup failure within 15 minutes means every agent is failing until the gateway restarts.</p>${unreadable}
<div class="table-wrap"><table><thead><tr><th scope="col">Signal</th><th scope="col">Count</th><th scope="col">Last</th><th scope="col">State</th></tr></thead><tbody>${signals || "<tr><td colspan=\"4\">No gateway signals available.</td></tr>"}</tbody></table></div></article>
</div>`;
}

function renderMemoryHealth(value, providers, features, nowMs = Date.now(), write = writeContext(null), healthWatch = null) {
  const health = asObject(value);
  const observedAt = safeInteger(health.observedAt);
  const observed = observedAt
    ? `<time datetime="${escapeHtml(new Date(observedAt).toISOString())}">${escapeHtml(describeObservedAge(observedAt, nowMs))}</time>`
    : escapeHtml(describeObservedAge(observedAt, nowMs));
  const embedding = asObject(asObject(providers).embedding);
  const cards = asObject(health.cards);
  const namespaces = asArray(health.namespaces)
    .filter((entry) => asObject(entry) && safeInteger(entry?.dimensions) !== null)
    .map((entry) => `<tr><td><code>${safeText(entry.id)}</code></td><td>${safeInteger(entry.dimensions)}</td><td>${safeInteger(entry.rows, 0)}</td></tr>`)
    .join("");
  const lastError = asObject(health.lastError);
  const error = lastError.component && lastError.code
    ? `<code>${safeText(lastError.component)}:${safeText(lastError.code)}</code>`
    : "none";
  return `<section class="panel" aria-labelledby="memory-health-title">
<div class="section-heading"><div><h2 id="memory-health-title">Memory Health</h2><p>Aggregate-only LanceDB status; no memory card content is shown. Snapshot observed ${observed}; it is refreshed in the background, so this page never waits for a scan.</p>${healthExplanation(health, nowMs)}</div>${renderBadge(health.status)}</div>
<div class="grid grid-3">
<article class="card"><h3>Embedding space</h3><dl><dt>Provider</dt><dd>${safeText(embedding.provider)}</dd><dt>Model</dt><dd>${safeText(embedding.model)}</dd><dt>Fingerprint</dt><dd><code>${safeText(embedding.fingerprint)}</code></dd><dt>Dimensions</dt><dd>${safeText(embedding.dimensions)}</dd></dl></article>
<article class="card"><h3>LanceDB</h3><dl><dt>Storage</dt><dd>${formatBytes(health.storage?.bytes)}</dd><dt>Scan complete</dt><dd>${health.storage?.complete === true ? "yes" : "no"}</dd><dt>Last health error</dt><dd>${error}</dd></dl></article>
<article class="card"><h3>Cards by agent</h3>${renderPartitionList(cards.byAgent, "No private agent cards observed.", write)}</article>
${renderRerankerCard(providers, features, write)}
</div>
<div class="grid grid-2"><article class="card"><h3>Cards by workspace</h3>${renderCountList(cards.byWorkspace, "No shared workspace cards observed.", { zeroHint: "These shared workspace partitions exist but hold no cards yet. A card gets there through /share <id>; recall still runs on each agent's private partition." })}</article><article class="card"><h3>Cards by primary agent</h3>${renderCountList(cards.byPrimaryAgent, "No channel-bound agent found.", { allowUnknown: true })}</article></div>
${renderHealthWatch(healthWatch, nowMs)}
<h3>Namespaces</h3><div class="table-wrap"><table><thead><tr><th scope="col">Namespace</th><th scope="col">Dimensions</th><th scope="col">Cards</th></tr></thead><tbody>${namespaces || "<tr><td colspan=\"3\">No namespace health data available.</td></tr>"}</tbody></table></div>
</section>`;
}

// Capacity & Runtime: read-only, the questions an operator asks when recall
// slows down or rows disappear — how full, when did gc last run, is the
// process under pressure, which limits apply.
function renderOperations(value, nowMs = Date.now()) {
  const ops = asObject(value);
  const gc = asObject(ops.gc);
  const cap = safeInteger(gc.maxMemoryCount);
  const last = asObject(gc.lastRun);
  const lastAt = safeInteger(last.at);
  const agentRows = asArray(gc.agents).filter((row) => asObject(row) && typeof row.id === "string").map((row) => {
    const pct = safeInteger(row.usedPct);
    const tone = pct === null ? "" : pct >= 90 ? " is-critical" : pct >= 75 ? " is-warning" : "";
    return `<tr><th scope="row"><code>${safeText(row.id)}</code></th><td>${safeInteger(row.cards, 0).toLocaleString("en-US")}</td>`
      + `<td>${cap ? `${cap.toLocaleString("en-US")}` : "—"}</td>`
      + `<td>${pct === null ? "—" : `<span class="headroom${tone}"><progress value="${Math.min(pct, 100)}" max="100" aria-label="${escapeHtml(`${row.id}: ${pct} % of the cap`)}"></progress> ${pct} %</span>`}</td>`
      + `<td>${safeInteger(row.activeAtGc) === null ? "—" : safeInteger(row.activeAtGc).toLocaleString("en-US")}</td>`
      + `<td>${safeInteger(row.archivedLastRun) === null ? "—" : safeInteger(row.archivedLastRun).toLocaleString("en-US")}</td></tr>`;
  }).join("");
  // Already escaped piece by piece: the <time> element must survive.
  const gcSummary = lastAt
    ? `Last run <time datetime="${escapeHtml(new Date(lastAt).toISOString())}">${escapeHtml(describeObservedAge(lastAt, nowMs))}</time>: ${safeInteger(last.totalArchived, 0).toLocaleString("en-US")} archived, ${safeInteger(last.totalSkipped, 0).toLocaleString("en-US")} skipped across ${safeInteger(last.agentsChecked, 0)} agents (${safeInteger(last.runs, 0)} runs on record).`
    : "No gc report found yet; the job writes one after its first run.";
  const pressure = asObject(ops.pressure);
  const level = typeof pressure.level === "string" ? pressure.level : "unknown";
  const pressureCard = ops.pressure
    ? `<article class="card"><div class="card-heading"><h3>Process pressure</h3>${renderBadge(level === "ok" ? "ready" : level === "warning" ? "degraded" : level === "critical" ? "failed" : "unavailable")}</div>
<dl><dt>RSS</dt><dd>${formatBytes(pressure.rssBytes)}</dd><dt>Heap used</dt><dd>${formatBytes(pressure.heapUsedBytes)}</dd><dt>Warning at</dt><dd>${formatBytes(pressure.warningBytes)}</dd><dt>Critical at</dt><dd>${formatBytes(pressure.criticalBytes)}</dd><dt>Gate</dt><dd>${pressure.gateEnabled === false ? "off — background work is never shed" : "on — low-priority work is shed above warning"}</dd></dl></article>`
    : `<article class="card"><h3>Process pressure</h3><p class="empty">No pressure reading available.</p></article>`;
  const runtimeRows = asArray(ops.runtime).filter((row) => asObject(row) && typeof row.key === "string").map((row) => {
    const value = row.value === null || row.value === undefined ? "—"
      : typeof row.value === "boolean" ? (row.value ? "on" : "off")
        : typeof row.value === "number" ? `${row.value.toLocaleString("en-US")}${row.unit ? ` ${escapeHtml(row.unit)}` : ""}` : safeText(row.value);
    return `<li><code>${safeText(row.key)}</code><span class="runtime-label">${safeText(row.label)}</span><strong>${value}</strong></li>`;
  }).join("");
  return `<section class="panel" aria-labelledby="operations-title">
<div class="section-heading"><div><h2 id="operations-title">Capacity &amp; Runtime</h2>
<p>How full each store is against <code>gc.maxMemoryCount</code>, what the last garbage-collection run did, whether the gateway process is under memory pressure, and the runtime limits in force. Read-only; the cap is changed on the Garbage Collection card, the limits in <a href="/config">OpenClaw config</a>.</p></div>${renderBadge(gc.enabled === false ? "disabled" : "enabled")}</div>
<div class="grid grid-2">
<article class="card card-wide"><h3>Store size against the cap</h3><p class="hint">${gcSummary}</p>
<div class="table-wrap"><table><thead><tr><th scope="col">Agent</th><th scope="col">Cards now</th><th scope="col">Cap</th><th scope="col">Used</th><th scope="col">Active at last gc</th><th scope="col">Archived last run</th></tr></thead><tbody>${agentRows || "<tr><td colspan=\"6\">No agent stores observed.</td></tr>"}</tbody></table></div>
${safeInteger(gc.moreAgents, 0) > 0 ? `<p class="hint">${safeInteger(gc.moreAgents, 0)} smaller stores not listed.</p>` : ""}
${cap ? "" : "<p class=\"hint\">No cap is set, so nothing is ever archived by count; the Used column stays empty.</p>"}</article>
${pressureCard}
<article class="card"><h3>Runtime limits</h3><ul class="count-list runtime-list">${runtimeRows || "<li>No runtime values available.</li>"}</ul></article>
</div>
</section>`;
}

function renderWorkspaceMatrix(value) {
  const matrix = asObject(value);
  const effects = asArray(matrix.disabledWorkspaceEffects)
    .map((effect) => `<li><code>${safeText(effect)}</code></li>`)
    .join("");
  const rows = asArray(matrix.overrides)
    .filter((entry) => asObject(entry))
    .map((entry) => `<tr><td><code>${safeText(entry.agentId)}</code></td><td><code>${safeText(entry.workspace)}</code></td><td>${entry.enabled === false ? "off" : "on"}</td><td>${safeInteger(entry.revision, 0)}</td></tr>`)
    .join("");
  return `<section class="panel" aria-labelledby="workspace-matrix-title">
<div class="section-heading"><div><h2 id="workspace-matrix-title">Workspace Matrix</h2><p>Workspace policy is on by default. Only durable overrides are listed.</p></div>${renderBadge(matrix.defaultEnabled === false ? "disabled" : "enabled")}</div>
<div class="table-wrap"><table><thead><tr><th scope="col">Agent</th><th scope="col">Workspace</th><th scope="col">PLUR1BUS</th><th scope="col">Revision</th></tr></thead><tbody>${rows || "<tr><td colspan=\"4\">No workspace overrides. The default remains on.</td></tr>"}</tbody></table></div>
<div class="notice"><strong>When a workspace is off:</strong> automatic hooks pause only for that agent/workspace; stored cards remain intact and other workspaces are unaffected.<ul>${effects || "<li>No pause list available.</li>"}</ul><p>Use the typed workspace-policy action or CLI from the authenticated OpenClaw session surface to change an override.</p></div>
</section>`;
}

// Die Speicherweise gilt fuer das ganze Plugin, nicht je Agent — deshalb ein
// einzelner Schalter auf der Capture-Karte statt einer Zeile je Agent.
function renderCaptureChunkingSwitch(card, captureChunking, write, pending = null) {
  if (card !== "capture") return "";
  const mark = pending ? pendingMark(pending, "capture.chunking") : "";
  const active = asObject(captureChunking).mode;
  const options = CAPTURE_CHUNKING_CHOICES.map((choice) => {
    const label = `<span class="switch-label">${escapeHtml(choice.label)}</span><span class="switch-detail">${escapeHtml(choice.detail)}</span>`;
    if (choice.id === active) return `<li class="switch-option is-current">${label}${renderBadge("current")}</li>`;
    if (write.mode !== "all") return `<li class="switch-option">${label}</li>`;
    return `<li class="switch-option">${label}`
      + `${formStart(write, "capture.chunking")}`
      + `<input type="hidden" name="choice" value="${escapeHtml(choice.id)}">`
      + `<button type="submit">Switch</button></form></li>`;
  }).join("");
  const jevWarning = active === "automatisch" && asObject(captureChunking).jevKey !== true
    ? '<p class="hint">No Jev key found: Automatic currently stores whole and parts, like Both.</p>'
    : "";
  const key = asObject(captureChunking);
  const source = key.jevKeySource === "config" ? "config" : key.jevKeySource === "environment" ? "environment" : "missing";
  const configured = key.jevKey === true;
  const sourceLabel = source === "config" ? "Konfiguration" : source === "environment" ? "Umgebung" : "unbekannt";
  const jevStatus = '<p id="jev-key-status" role="status"><strong>Jev-Key:</strong> '
    + `<span class="badge badge-${configured ? "configured" : "missing"}">${configured ? "Schlüssel vorhanden" : "Kein Schlüssel hinterlegt"}</span>`
    + (configured ? ` <span>Quelle: ${sourceLabel}</span>` : "")
    + '</p><p class="hint">Gilt für alle Agenten dieser PLUR1BUS-Installation. Ein Schlüssel in der Konfiguration hat Vorrang vor der Umgebung.</p>';
  const jevForms = write.mode === "all"
    ? `${formStart(write, "capture.jevKey.save")}`
      + '<label>Jev API key <input type="password" name="api_key" autocomplete="new-password" maxlength="1024" value=""></label>'
      + '<button type="submit">Save / Replace</button></form>'
      + `${source === "config" ? `${formStart(write, "capture.jevKey.remove")}<button type="submit">Remove stored key</button></form>` : ""}`
      + '<p class="hint">Leave blank to keep the key. Removal restores the configured environment fallback (TYPESAFE_API_KEY by default).</p>'
      + '<p class="hint" id="jev-key-bridge-status" role="status">Key editing needs Settings → Labs → Custom plugin UI and an operator with write access. If unavailable, use OpenClaw Config.</p>'
    : "";
  return `<fieldset class="feature-models"><legend>Storage mode${mark}</legend>`
    + `<p class="feature-note">How a captured turn is stored once it is long enough to split. Applies to new turns only.</p>`
    + jevWarning
    + `<ul class="switch-list switch-stack">${options}</ul>`
    + jevStatus + jevForms
    + (write.mode === "all" ? "" : '<p class="hint">Set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config to switch here.</p>')
    + `</fieldset>`;
}

// One matrix instead of a fieldset per card: `llmRouter.agentModels` is
// agent x task, and a table shows that shape. The default row is what most
// operators want; the per-task rows sit behind a disclosure so 21 x N selects
// do not dominate the page.
function renderModelCell(agent, feature, current, inherited, write, models, expanded = true, pending = null, viewAgent = "") {
  const id = `model-${agent.id}-${feature}`;
  const mark = pending ? pendingMark(pending, `model:${agent.id}.${feature}`) : "";
  // The inherited model belongs under the field, not inside the option text:
  // in a narrow cell "Inherit — anthropic/claude-haiku-" is cut off mid-name.
  const below = inherited ? `<span class="inherit">Inherits ${escapeHtml(inherited)}</span>` : "";
  if (!expanded) {
    const text = `<span class="inherit">${escapeHtml(inherited ? `Inherits ${inherited}` : "Inherits the OpenClaw route")}</span>`;
    if (write.mode !== "all") return `<td>${text}${mark}</td>`;
    // Progressive disclosure without script: the link re-renders the page with this one cell open.
    const params = `edit=${encodeURIComponent(`${agent.id}.${feature}`)}${viewAgent ? `&agent=${encodeURIComponent(viewAgent)}` : ""}`;
    return `<td>${text}${mark} <a class="cell-edit" href="?${escapeHtml(params)}#llm-tasks-title">Change</a></td>`;
  }
  // The default row has nothing to inherit from: without it, each task keeps
  // its own route, which the task rows spell out one by one.
  const emptyLabel = feature === "*" ? "No agent default — tasks keep their routes" : "Inherit";
  const options = `<option value=""${current ? "" : " selected"}>${escapeHtml(emptyLabel)}</option>`
    + (current && !models.some((model) => model.id === current)
      ? `<option value="${escapeHtml(current)}" selected disabled>${escapeHtml(current)} (no longer configured)</option>` : "")
    + renderModelOptions(models, current, { permissions: true });
  const select = `<select id="${escapeHtml(id)}" name="model" aria-label="${escapeHtml(`${feature === "*" ? "Default model" : feature} for ${agent.id}`)}"${write.mode === "all" ? "" : " disabled"}>${options}</select>`;
  if (write.mode !== "all") return `<td>${select}${below}${mark}</td>`;
  return `<td>${formStart(write, "feature.model")}<input type="hidden" name="agent" value="${escapeHtml(agent.id)}">`
    + `<input type="hidden" name="feature" value="${escapeHtml(feature)}">${select}<button type="submit">Save</button></form>${below}${mark}</td>`;
}

// Chat model per workspace: one row per chat agent (those with a heartbeat).
// Unlike the task table below, this is the model the agent answers with.
// One table row: the model select of one agent, shared by the chat card and
// the per-workspace subagent blocks.
function renderChatModelRow(agent, write) {
  const chosen = typeof agent.chosen === "string" ? agent.chosen : "";
  const models = asArray(agent.models);
  const options = `<option value=""${chosen ? "" : " selected"}>Profile default</option>`
    + (chosen && !models.some((model) => model.id === chosen)
      ? `<option value="${escapeHtml(chosen)}" selected disabled>${escapeHtml(chosen)} (no longer allowed)</option>` : "")
    + renderModelOptions(models, chosen);
  // Its own field name: the task table's selects are all called "model".
  const select = `<select name="chat_model" aria-label="${escapeHtml(`Chat model for ${agent.id}`)}"${write.mode === "all" ? "" : " disabled"}>${options}</select>`;
  const running = `<span class="hint">Running now: ${safeText(agent.running || "none")}</span>`;
  const control = write.mode === "all"
    ? `${formStart(write, "chat.model")}<input type="hidden" name="agent" value="${escapeHtml(agent.id)}">${select}<button type="submit">Save</button></form>`
    : select;
  return `<tr><th scope="row">${safeText(agent.label)}${agent.label !== agent.id ? ` <code>${safeText(agent.id)}</code>` : ""}${running}</th><td>${control}</td></tr>`;
}

function renderChatModels(chatControls, write) {
  const agents = asArray(asObject(chatControls).agents).filter((agent) => asObject(agent) && typeof agent.id === "string");
  if (!agents.length) return "";
  const rows = agents.map((agent) => renderChatModelRow(agent, write)).join("");
  return `<section class="panel" aria-labelledby="chat-models-title">
<div class="section-heading"><div><h2 id="chat-models-title">Chat model</h2>
<p>The model each workspace's chat agent answers with. Saving applies to new sessions after the configuration reload and releases pinned active sessions of that agent, so they follow from their next turn; heartbeat sessions keep their own model. The list holds the models the agent knows and <code>agents.defaults.modelPolicy.allow</code> admits. <strong>Profile default</strong> removes the choice; the agent keeps its current model until the next gateway start. ${write.mode === "all" ? "" : 'To change models here, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p></div></div>
<div class="table-wrap"><table><tbody>${rows}</tbody></table></div>
</section>`;
}

// Conversation compaction model per chat agent. The name and the first sentence
// keep it apart from the "Memory compaction" task row: that one is the nightly
// store cleanup, this one summarizes the chat context. The line under each
// select always says what applies without a choice, never "inherits".
function renderCompactionModels(compactionControls, write) {
  const controls = asObject(compactionControls);
  const agents = asArray(controls.agents).filter((agent) => asObject(agent) && typeof agent.id === "string");
  if (!agents.length) return "";
  const shared = typeof controls.shared === "string" ? controls.shared : "";
  const fallback = shared ? `${shared} (shared setting)` : "the session's own model";
  const rows = agents.map((agent) => {
    const chosen = typeof agent.chosen === "string" ? agent.chosen : "";
    const models = asArray(agent.models);
    const options = `<option value=""${chosen ? "" : " selected"}>No own model</option>`
      + (chosen && !models.some((model) => model.id === chosen)
        ? `<option value="${escapeHtml(chosen)}" selected disabled>${escapeHtml(chosen)} (set in openclaw.json)</option>` : "")
      + renderModelOptions(models, chosen);
    const select = `<select name="compaction_model" aria-label="${escapeHtml(`Conversation compaction model for ${agent.id}`)}"${write.mode === "all" ? "" : " disabled"}>${options}</select>`;
    const control = write.mode === "all"
      ? `${formStart(write, "compaction.model")}<input type="hidden" name="agent" value="${escapeHtml(agent.id)}">${select}<button type="submit">Save</button></form>`
      : select;
    return `<tr><th scope="row">${safeText(agent.label)}${agent.label !== agent.id ? ` <code>${safeText(agent.id)}</code>` : ""}</th>`
      + `<td>${control}<span class="hint">Without a choice: ${safeText(fallback)}</span></td></tr>`;
  }).join("");
  return `<section class="panel" aria-labelledby="compaction-models-title">
<div class="section-heading"><div><h2 id="compaction-models-title">Conversation compaction model</h2>
<p>The model that summarizes an agent's chat context when it fills up or on <code>/compact</code>. This is OpenClaw's conversation compaction, not the <strong>Memory compaction</strong> task below, which tidies the memory store at night. A choice is written to <code>agents.entries.&lt;id&gt;.compaction.model</code> and needs an OpenClaw version that knows this key; a chosen model is used exactly, without the session's fallback chain. ${write.mode === "all" ? "" : 'To change models here, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p></div></div>
<div class="table-wrap"><table><tbody>${rows}</tbody></table></div>
</section>`;
}

// Temperament per agent: the same setting as `/plur1bus temperament`. Preset
// names stay German because they are the stored values; the projection
// (lib/agent-temperament.js) formats option labels, legend and both row lines,
// so this renderer only escapes them. The select shows the saved choice; the
// "Running now" line shows what runs and is marked while the plugin reload is
// outstanding.
function renderAgentTemperaments(temperamentControls, write, pending) {
  const controls = asObject(temperamentControls);
  const presets = asArray(controls.presets).filter((preset) => asObject(preset) && typeof preset.id === "string");
  const agents = asArray(controls.agents).filter((agent) => asObject(agent) && typeof agent.id === "string");
  if (!agents.length || !presets.length) return "";
  const rows = agents.map((agent) => {
    const chosen = typeof agent.chosen === "string" ? agent.chosen : "";
    const known = presets.some((preset) => preset.id === chosen);
    const options = `<option value=""${chosen ? "" : " selected"}>No own choice</option>`
      + (chosen && !known ? '<option value="custom" selected disabled>Custom values (set in openclaw.json)</option>' : "")
      + presets.map((preset) => `<option value="${escapeHtml(preset.id)}"${preset.id === chosen ? " selected" : ""}>${safeText(preset.label, escapeHtml(preset.id))}</option>`).join("");
    const select = `<select name="temperament" aria-label="${escapeHtml(`Temperament for ${agent.id}`)}"${write.mode === "all" ? "" : " disabled"}>${options}</select>`;
    const control = write.mode === "all"
      ? `${formStart(write, "temperament.set")}<input type="hidden" name="agent" value="${escapeHtml(agent.id)}">${select}<button type="submit">Save</button></form>`
      : select;
    const shared = agent.id === "default"
      ? '<span class="hint">Subagents and every agent without its own row; <code>main</code> does not fall back to this. This row sets the mood only; dreams and reply style use only an agent\'s own choice.</span>'
      : "";
    const mark = pending ? pendingMark(pending, `temperament:${agent.id}`) : "";
    return `<tr><th scope="row">${safeText(agent.label)}${agent.label !== agent.id ? ` <code>${safeText(agent.id)}</code>` : ""}${shared}`
      + `<span class="hint">Running now: ${safeText(agent.running)}${mark}</span></th>`
      // A block, so the line sits under the select in the read-only page too (no form there).
      + `<td>${control}<div class="hint">Without a choice: ${safeText(agent.fallback)}</div></td></tr>`;
  }).join("");
  const legend = presets.map((preset) => `<dt>${safeText(preset.id)}</dt><dd>${safeText(preset.legend)}</dd>`).join("");
  return `<section class="panel" aria-labelledby="temperament-title">
<div class="section-heading"><div><h2 id="temperament-title">Temperament</h2>
<p>How strongly each agent's mood reacts to a conversation and how long it lasts. An agent's own choice also colours its dreams and reply style. Same setting as <code>/plur1bus temperament</code>, stored under <code>emotion.temperaments.&lt;agent&gt;</code>. Saving reloads the plugin (about a minute); the current mood is kept. ${write.mode === "all" ? "" : 'To change it here, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p></div></div>
<div class="table-wrap"><table><tbody>${rows}</tbody></table></div>
<details class="legend"><summary>What the presets do</summary><dl>${legend}</dl>
<p>“Reacts ×1.5” moves the mood one and a half times as far per message; “mood lasts ×1.3” takes 1.3 times as long to settle back to the resting mood.</p></details>
</section>`;
}

// Subagent models: one collapsible block per chat workspace, listing the
// subagents that serve it. Same row, same write action as the chat card.
function renderSubagentModels(subagentControls, write) {
  const workspaces = asArray(asObject(subagentControls).workspaces).filter((ws) => asObject(ws) && typeof ws.id === "string");
  const blocks = workspaces.map((ws) => {
    const agents = asArray(ws.agents).filter((agent) => asObject(agent) && typeof agent.id === "string");
    if (!agents.length) return "";
    const rows = agents.map((agent) => renderChatModelRow(agent, write)).join("");
    return `<details class="matrix-tasks"><summary>Subagents of ${safeText(ws.label)} (${agents.length})</summary>`
      + `<div class="table-wrap"><table><tbody>${rows}</tbody></table></div></details>`;
  }).filter(Boolean).join("");
  if (!blocks) return "";
  return `<section class="panel" aria-labelledby="subagent-models-title">
<div class="section-heading"><div><h2 id="subagent-models-title">Subagent models</h2>
<p>The model each subagent of a workspace answers with. Saving works like the chat model above: new sessions after the configuration reload, pinned active sessions of that subagent are released.</p></div></div>
${blocks}
</section>`;
}

function renderLlmTaskMatrix(modelControls, settings, write, pending = null, view = {}) {
  const controls = asObject(modelControls);
  const all = asArray(controls.agents).filter((agent) => asObject(agent) && typeof agent.id === "string");
  if (!all.length) return "";
  // Beyond four columns the table starves every select; show one agent then,
  // picked by ?agent= — a view parameter, so it works read-only too.
  const tabbed = all.length > MATRIX_MAX_COLUMNS;
  const chosen = tabbed ? (all.find((agent) => agent.id === view.agent) || all[0]) : null;
  const agents = tabbed ? [chosen] : all;
  const viewAgent = tabbed ? chosen.id : "";
  const catalogue = [...new Map(all.flatMap((agent) => asArray(agent.models)).map((model) => [model.id, model])).values()];
  const hostDefault = asArray(asObject(asObject(settings).byCard)["llm-tasks"]).find((setting) => setting?.id === "llmRouter.defaultModel");
  // The background default is the reference for every task on this page; the
  // agent's chat model only applies when nothing else is set. Its own box, so
  // the table below cannot be mistaken for the place where it lives.
  const hostDefaultRow = hostDefault
    ? `<div class="host-default"><h3>Background default for every agent</h3><div class="settings settings-wide">${renderSettingRow(hostDefault, write, catalogue, pending)}</div></div>`
    : "";
  const tabs = tabbed
    ? `<nav class="agent-tabs" aria-label="Agent"><span class="hint">Agent:</span>${all.map((agent) => (agent.id === chosen.id
        ? `<span class="agent-tab is-current" aria-current="true">${safeText(agent.label)}</span>`
        : `<a class="agent-tab" href="?agent=${encodeURIComponent(agent.id)}#llm-tasks-title">${safeText(agent.label)}</a>`)).join("")}</nav>`
    : "";
  const head = `<tr><th scope="col">Task</th>${agents.map((agent) => `<th scope="col">${safeText(agent.label)}${agent.label !== agent.id ? ` <code>${safeText(agent.id)}</code>` : ""}`
    + `<span class="hint">Background default: ${safeText(agent.agentDefault || asObject(hostDefault).value || "none")}</span>`
    + `<span class="hint">Chat model (last resort): ${safeText(agent.defaultModel || "none")}</span></th>`).join("")}</tr>`;
  const defaultRow = `<tr><th scope="row">Default for all tasks<span class="hint">Applies to every task of this agent without its own choice.</span></th>${agents.map((agent) =>
    renderModelCell(agent, "*", typeof agent.agentDefault === "string" ? agent.agentDefault : "", "", write, asArray(agent.models), true, pending, viewAgent)).join("")}</tr>`;
  const tasks = asArray(all[0].features).filter((feature) => asObject(feature) && typeof feature.id === "string");
  const taskRows = tasks.map((task) => `<tr><th scope="row">${safeText(task.label)}<span class="hint">${safeText(task.card)}</span></th>${agents.map((agent) => {
    const feature = asArray(agent.features).find((entry) => entry.id === task.id) || {};
    const inherited = feature.inheritedModel ? `${feature.inheritedModel}${feature.direct ? (agent.agentDefault ? " (replaces direct route)" : " (direct route)") : ""}` : "";
    const current = typeof feature.model === "string" ? feature.model : "";
    // 21 tasks x N agents x the whole catalogue would be several hundred KB of
    // <option>s; a cell only carries the select while it holds a choice or was opened.
    return renderModelCell(agent, task.id, current, inherited, write, asArray(agent.models), Boolean(current) || write.edit === `${agent.id}.${task.id}`, pending, viewAgent);
  }).join("")}</tr>`).join("");
  const overridden = all.reduce((n, agent) => n + asArray(agent.features).filter((f) => f.model).length, 0);
  const selection = controls.selection === "configured"
    ? "Columns follow <code>llmRouter.dashboardAgents</code>."
    : "Agents are the standing ones (those with a heartbeat) plus any agent with a saved choice; set <code>llmRouter.dashboardAgents</code> to pick others.";
  const taskTable = `<div class="table-wrap matrix"><table><thead>${head}</thead><tbody>${taskRows}</tbody></table></div>`;
  return `<section class="panel" aria-labelledby="llm-tasks-title">
<div class="section-heading"><div><h2 id="llm-tasks-title">LLM Tasks</h2>
<p>Which model each agent uses for PLUR1BUS's background tasks — not for chatting. A task choice beats the agent default, the agent default beats the background default above, and that beats every route from the config file. <strong>Inherit</strong> removes the choice; the line under each field says what runs instead. Models marked † are not yet in the plugin's model permissions; saving one grants exactly that model. ${selection} ${write.mode === "all" ? "Changes go through OpenClaw's normal configuration reload, which takes about a minute." : 'To change models here, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p>
<p class="summary" role="status">${escapeHtml(`${all.length} agent${all.length === 1 ? "" : "s"}, ${all.filter((a) => a.agentDefault).length} with a default, ${overridden} task override${overridden === 1 ? "" : "s"}`)}</p></div></div>
${hostDefaultRow}${tabs}
<div class="table-wrap matrix"><table><thead>${head}</thead><tbody>${defaultRow}</tbody></table></div>
${tabbed ? taskTable : `<details class="matrix-tasks"${overridden || write.edit ? " open" : ""}><summary>Per-task overrides (${tasks.length} tasks)</summary>${taskTable}</details>`}
</section>`;
}

// One compact row per setting: label, current value as a select or number
// field, Save. Toggles and operator decisions share this — the table in
// lib/dashboard-settings.js decides what is offered, the page only renders it.
function settingLabel(setting, value) {
  if (setting.type === "boolean") return value ? "On" : "Off";
  if (setting.type === "enum") return value === true ? "On" : value === false ? "Off" : String(value);
  return value === null || value === undefined || value === "" ? "not set" : String(value);
}

function renderSettingRow(setting, write, models = [], pending = null) {
  const id = `setting-${setting.id.replaceAll(/[^A-Za-z0-9_-]/g, "-")}`;
  const value = setting.value;
  let field;
  if (setting.type === "number" && setting.range) {
    const position = Math.max(setting.min, Math.min(setting.max, value));
    field = `<input type="range" id="${escapeHtml(id)}" name="value" value="${position}" min="${setting.min}" max="${setting.max}" step="1"${write.mode === "all" ? "" : " disabled"}>`
      + `<output for="${escapeHtml(id)}">${position} ms</output>`;
    if (position !== value) field += `<span class="hint">Running now: ${safeText(value)} ms</span>`;
  } else if (setting.type === "number") {
    field = `<input type="number" id="${escapeHtml(id)}" name="value" value="${escapeHtml(value ?? "")}"${Number.isFinite(setting.min) ? ` min="${setting.min}"` : ""}${Number.isFinite(setting.max) ? ` max="${setting.max}"` : ""} step="1"${write.mode === "all" ? "" : " disabled"}>`;
  } else if (setting.type === "model") {
    const current = typeof value === "string" ? value : "";
    field = `<select id="${escapeHtml(id)}" name="value"${write.mode === "all" ? "" : " disabled"}><option value=""${current ? "" : " selected"}>No host-wide default</option>`
      + (current && !models.some((model) => model.id === current) ? `<option value="${escapeHtml(current)}" selected disabled>${escapeHtml(current)} (no longer configured)</option>` : "")
      + renderModelOptions(models, current, { permissions: true }) + "</select>";
  } else {
    field = `<select id="${escapeHtml(id)}" name="value"${write.mode === "all" ? "" : " disabled"}>`
      + asArray(setting.values).map((candidate) => `<option value="${escapeHtml(String(candidate))}"${candidate === value ? " selected" : ""}>${escapeHtml(settingLabel(setting, candidate))}</option>`).join("") + "</select>";
  }
  const mark = pending ? pendingMark(pending, setting.id) : "";
  const label = `<label for="${escapeHtml(id)}">${safeText(setting.label)}${mark}${setting.hint ? `<span class="hint">${safeText(setting.hint)}</span>` : ""}</label>`;
  if (write.mode !== "all") return `<div class="setting-row">${label}<div class="setting-field">${field}</div></div>`;
  return `<div class="setting-row">${label}${formStart(write, "setting.set")}<input type="hidden" name="setting" value="${escapeHtml(setting.id)}"><div class="setting-field">${field}<button type="submit">Save</button></div></form></div>`;
}

function renderCardSettings(card, settings, write, pending) {
  const rows = asArray(asObject(asObject(settings).byCard)[card]).filter((setting) => asObject(setting) && typeof setting.id === "string");
  if (!rows.length) return "";
  const off = rows.some((setting) => setting.id === "recall.supersession.mode" && setting.value === "off");
  return `<div class="settings">${rows.map((setting) => renderSettingRow(setting, write, [], pending)).join("")}${off ? '<p class="hint">Supersession lookup is off.</p>' : ""}</div>`;
}

function renderSupersessionRecall(summary) {
  if (!summary?.total) return "";
  const showBackfill = summary.byAgent.some(counts => counts.backfill);
  const causes = counts => counts ? `timeout ${counts.timeout}, provider ${counts.provider}, invalid ${counts.invalid}` : "—";
  const backfillCells = (progress) => {
    if (!showBackfill) return "";
    if (!progress) return "<td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td>";
    const rows = `${progress.checkedRows} checked, ${progress.eligibleRows} eligible`;
    const cursor = progress.cursorAt ? new Date(progress.cursorAt).toISOString() : "—";
    return `<td>${rows}${progress.enabled ? "" : " (paused)"}</td><td>${progress.callsToday}</td><td>${cursor}</td><td>${progress.done ? "Yes" : "No"}</td><td>${progress.openFailures} open / ${progress.finalFailures} final</td><td>${causes(progress.failures)}</td>`;
  };
  const row = (label, counts) => `<tr><th scope="row">${safeText(label)}</th><td>${counts.recalls}</td>`
    + `<td>${counts.avgMs.toFixed(1)} ms</td><td>${counts.maxMs} ms</td>`
    + `<td>${counts.timeouts} (${(counts.timeoutRate * 100).toFixed(1)}%)</td>`
    + `<td>${counts.marked} (${counts.plannedMarked} planned)</td><td>${counts.inserted} (${counts.plannedInserted} planned)</td>`
    + `<td>${causes(counts.scanFailures)}</td>${backfillCells(counts.backfill)}</tr>`;
  return `<article class="card" aria-labelledby="supersession-recall-title">
<h3 id="supersession-recall-title">Supersession since gateway start</h3>
<p class="hint">Lookup counts reset when the gateway process restarts. Planned changes include those measured in shadow mode.${showBackfill ? " Forward and backfill failure counts and backfill progress are kept on disk." : ""}</p>
<div class="table-wrap"><table><thead><tr><th scope="col">Agent</th><th scope="col">Lookups</th><th scope="col">Average</th><th scope="col">Longest</th><th scope="col">Timeouts</th><th scope="col">Marked</th><th scope="col">Inserted</th><th scope="col">Forward failures</th>${showBackfill ? '<th scope="col">Backfill rows</th><th scope="col">Calls today (UTC)</th><th scope="col">Backfill cursor (UTC)</th><th scope="col">Done</th><th scope="col">Open / final</th><th scope="col">Backfill failures</th>' : ""}</tr></thead>
<tbody>${summary.byAgent.map((counts) => row(counts.agentId, counts)).join("")}</tbody><tfoot>${row("Total", summary.total)}</tfoot></table></div>
</article>`;
}

function renderFeatureControls(values, captureChunking, settings, write = writeContext(null), pending = null, supersessionRecall = null) {
  const cards = asArray(values).filter((entry) => asObject(entry));
  const counts = { enabled: 0, degraded: 0, disabled: 0 };
  const rendered = cards.map((entry) => {
    const state = entry.effective === true ? "enabled" : entry.configured === true ? "degraded" : "disabled";
    counts[state] += 1;
    const purpose = typeof entry.purpose === "string" && entry.purpose ? entry.purpose : "";
    const dependencies = asArray(entry.dependencies)
      .map((dependency) => `<code>${safeText(dependency)}</code>`).join(" ");
    const reason = typeof entry.reason === "string" && entry.reason ? entry.reason : "";
    // Purpose and reason are rendered as text, not as a title attribute: a
    // hover is neither keyboard reachable nor reliably announced.
    const details = [
      purpose ? `<p class="feature-purpose">${escapeHtml(purpose)}</p>` : "",
      reason ? `<p class="feature-note"><span class="label">Blocked by</span> <code>${escapeHtml(reason)}</code></p>` : "",
      dependencies ? `<p class="feature-note"><span class="label">Needs</span> ${dependencies}</p>` : "",
    ].join("");
    return `<li class="card feature-card"><div class="card-heading"><h3>${safeText(entry.label)}</h3>${renderBadge(state)}</div>${details}${renderCaptureChunkingSwitch(entry.id, captureChunking, write, pending)}${renderCardSettings(entry.id, settings, write, pending)}</li>`;
  }).join("");
  const summary = `${counts.enabled} running, ${counts.degraded} blocked, ${counts.disabled} off`;
  return `<section class="panel" aria-labelledby="feature-controls-title">
<div class="section-heading"><div><h2 id="feature-controls-title">Feature Controls</h2>
<p>Most PLUR1BUS features are opt-out: an absent switch means on, only an explicit <code>enabled: false</code> turns one off; a card marked "off by default" is the exception. <strong>Running</strong> is active, <strong>blocked</strong> is switched on but held back by a dependency, <strong>off</strong> is switched off. ${write.mode === "all" ? "Each card carries its switch and its operating decisions; the thresholds stay in <a href=\"/config\">OpenClaw config</a>." : 'Switches and decisions are shown here; to change them, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p>
<p>Which model a task uses is chosen per agent under <a href="#llm-tasks-title">LLM Tasks</a>.</p>
<p class="summary" role="status">${escapeHtml(summary)}</p></div></div>
<ul class="grid grid-3 card-list">${rendered || "<li class=\"empty\">Feature cards are not available.</li>"}</ul>
${renderSupersessionRecall(supersessionRecall)}
</section>`;
}

// Every credential the control-plane projection reports, with the exact
// config path an operator has to edit and a one-line purpose. The projection
// carries eight; showing only four left half of them invisible.
const CREDENTIAL_UI_DEFINITIONS = Object.freeze([
  ["embedding", "Embedding", "embedding.apiKey", "Turns text into vectors for storage and recall. Without it PLUR1BUS cannot write or search memories."],
  ["embeddingFallback", "Embedding fallback", "embedding.fallback.apiKey", "Used only when the primary embedding provider fails. Optional, but recall stops during an outage without it."],
  ["reranker", "Reranker", "reranker.apiKey", "Re-orders recall candidates for relevance. Optional; recall works without it, just less precisely."],
  ["merging", "Merging", "merging.apiKey", "Lets the model decide whether two similar memories describe the same fact."],
  ["knowledgePromotion", "Knowledge promotion", "schicht15.apiKey", "Promotes recurring findings into long-term knowledge."],
  ["skillMiner", "Skill Miner", "skillMiner.apiKey", "Derives reusable skills from past conversations."],
  ["criticalPush", "Critical push", "criticalPush.apiKey", "Sends urgent memory findings to the operator."],
  ["emotionTier3", "Emotion tier 3", "emotion.t3.apiKey", "Optional deep affective analysis of a conversation turn."],
]);

const CREDENTIAL_STATUS_HELP = Object.freeze({
  configured: "A value or reference is present. PLUR1BUS never reads it here, so this says nothing about whether the key is still valid.",
  host_route: "No key of its own, and none needed: this capability runs on OpenClaw's configured model route. Nothing is missing here.",
  missing: "Nothing is configured at this path, the runtime's default environment variable is unset, and there is no host route to fall back on. The feature that needs it stays off.",
  not_required: "This provider needs no key: a local model, or the capability is switched off.",
  optional: "Not switched on. This capability is optional, so nothing is missing.",
  invalid: "Something is configured but it is neither a string nor a recognised SecretRef. Fix the shape, otherwise the feature stays off.",
});

const CREDENTIAL_SOURCE_HELP = Object.freeze({
  plaintext: "The key sits directly in the config file. Works, but a SecretRef keeps it out of backups and diffs.",
  env: "Resolved from the environment variable named in apiKeyEnv at runtime.",
  env_default: "No config path is set; the runtime falls back to its default environment variable, and that variable is present.",
  store: "Resolved from the OpenClaw secret store.",
  file: "Read from a file on disk.",
  exec: "Produced by an external command at runtime.",
});

function credentialHelp(map, key, fallback) {
  const text = key && Object.hasOwn(map, key) ? map[key] : fallback;
  return escapeHtml(text);
}

// 7.12.48: geminte Skills je Workspace, mit Freigabe, Ablehnung und Rueckzug.
// Jede Angabe auf einer Karte ist Modellausgabe aus Gedaechtnis-Auszuegen und
// geht ausschliesslich durch escapeHtml; die Projektion hat die Laengen
// bereits gedeckelt.
const SKILL_STATUS_LABEL = Object.freeze({
  pending_review: "pending",
  activation_partial: "partially applied",
  active: "active",
});

function renderSkillActionButton(write, action, agentId, proposalId, label, secondary = false) {
  return formStart(write, action)
    + `<input type="hidden" name="agent" value="${escapeHtml(agentId)}">`
    + `<input type="hidden" name="proposal" value="${escapeHtml(proposalId)}">`
    + `<button type="submit"${secondary ? " class=\"button-secondary\"" : ""}>${escapeHtml(label)}</button></form>`;
}

function renderSkillCard(proposal, agentId, write, available) {
  const status = SKILL_STATUS_LABEL[proposal.status] ? proposal.status : "pending_review";
  const confidence = Number.isFinite(proposal.confidence) ? `${Math.round(proposal.confidence * 100)} %` : "unknown";
  const evidence = [
    `${Number.isFinite(proposal.memories) ? proposal.memories : 0} memories`,
    Number.isFinite(proposal.score) ? `score ${proposal.score}` : "",
    proposal.grade ? `grade ${proposal.grade}` : "",
  ].filter(Boolean).join(" · ");
  const discovered = proposal.discoveredAt ? proposal.discoveredAt.slice(0, 10) : "unknown";
  const benefit = proposal.benefit
    || (proposal.description ? "Saves the agent from rediscovering this procedure; the evidence shows it recurred." : "");
  const examples = asArray(proposal.examples).map((example) => `<li>${escapeHtml(example)}</li>`).join("");
  const actions = [];
  if (write.skills && available) {
    if (status === "pending_review" && proposal.bound) {
      actions.push(renderSkillActionButton(write, "skill.approve", agentId, proposal.id, "Approve"));
      actions.push(renderSkillActionButton(write, "skill.reject", agentId, proposal.id, "Decline", true));
    } else if (status === "pending_review") {
      actions.push(renderSkillActionButton(write, "skill.reject", agentId, proposal.id, "Decline", true));
    } else if (status === "activation_partial") {
      actions.push(renderSkillActionButton(write, "skill.approve", agentId, proposal.id, "Finish approval"));
      actions.push(renderSkillActionButton(write, "skill.retire", agentId, proposal.id, "Withdraw", true));
    } else {
      actions.push(renderSkillActionButton(write, "skill.retire", agentId, proposal.id, "Withdraw", true));
    }
  }
  const notes = [];
  if (status === "pending_review" && !proposal.bound) {
    notes.push("No Workshop binding: mined before the Workshop integration, so it can only be declined.");
  }
  if (status === "active" && proposal.location === "workshop") {
    notes.push("Applied through the OpenClaw Skill Workshop. Withdraw removes its Workshop directory and blocks the name for future mining.");
  }
  return `<li class="card skill-card">
<div class="card-heading"><h3>${escapeHtml(proposal.title)}</h3>${renderBadge(status, SKILL_STATUS_LABEL[status])}</div>
<dl><dt>Skill</dt><dd><code>${escapeHtml(proposal.skillName)}</code></dd>
<dt>Category</dt><dd>${escapeHtml(proposal.category || "workflow")}</dd>
<dt>Evidence</dt><dd>${escapeHtml(evidence)} · confidence ${escapeHtml(confidence)}</dd>
<dt>Discovered</dt><dd>${escapeHtml(discovered)}</dd></dl>
<p class="feature-purpose">${escapeHtml(proposal.description || "No description was extracted.")}</p>
${benefit ? `<p class="skill-benefit"><span class="label">Benefit</span> ${escapeHtml(benefit)}</p>` : ""}
<details><summary>Instructions the agent would follow</summary><pre>${escapeHtml(proposal.instructions || "No instructions were extracted.")}</pre>${examples ? `<ul>${examples}</ul>` : ""}</details>
${notes.map((note) => `<p class="hint">${escapeHtml(note)}</p>`).join("")}
${actions.length ? `<div class="skill-actions">${actions.join("")}</div>` : ""}
</li>`;
}

function renderSkillWorkshop(value, write = writeContext(null)) {
  const status = asObject(value);
  const counts = asObject(status.counts);
  const available = status.available === true;
  const modeText = status.mode === "on"
    ? "always on (skillMiner.autoApply = on)"
    : status.mode === "off"
      ? "off (skillMiner.autoApply = off): every mined skill waits here for approval"
      : `follows the host (skillMiner.autoApply = host, skills.workshop.autonomous.mode = ${escapeHtml(status.hostMode || "propose")})`;
  const summary = `${Number(counts.pending) || 0} pending, ${Number(counts.active) || 0} active, ${Number(counts.rejected) || 0} declined`;
  const groups = asArray(status.workspaces).map((workspace) => {
    const agents = asArray(workspace.agents).map((agent) => {
      const cards = asArray(agent.proposals).map((proposal) => renderSkillCard(proposal, agent.agentId, write, available)).join("");
      return `<h4>Agent <code>${escapeHtml(agent.agentId)}</code></h4><ul class="grid grid-2 card-list">${cards || "<li class=\"empty\">No open or active mined skills.</li>"}</ul>`;
    }).join("");
    return `<div class="skill-group"><h3>Workspace <code>${escapeHtml(workspace.id)}</code></h3>${agents}</div>`;
  }).join("");
  const readOnlyNote = !write.skills
    ? `<p class="hint">Approve, decline and withdraw need <code>controlUi.writeActions: "all"</code>; this page is ${write.mode === "off" ? "read-only" : "limited to reranker switching"}.</p>`
    : !available
      ? "<p class=\"hint\">The OpenClaw Skill Workshop capability is unavailable, so proposals cannot be applied or rejected from here.</p>"
      : "";
  return `<section class="panel" aria-labelledby="skill-workshop-title">
<div class="section-heading"><div><h2 id="skill-workshop-title">Mined Skills</h2>
<p>The Skill Miner runs weekly per agent, clusters corroborated memories of the last 30 days, and lets the model extract procedures that recurred. Each result is filed as a draft in the OpenClaw Skill Workshop. <strong>Approve</strong> applies the draft to the agent's Workshop directory, so future sessions can follow it, and marks its evidence as corroborated. <strong>Decline</strong> rejects the draft and blocks the name for future mining. <strong>Withdraw</strong> removes an already applied skill. Auto-apply: ${modeText}.</p>
<p class="summary" role="status">${escapeHtml(summary)}</p>${readOnlyNote}</div></div>
${groups || "<p class=\"empty\">No mined skills yet. The next weekly run files its findings here.</p>"}
</section>`;
}

function renderObsidianVault(value) {
  const vault = asObject(value) || {};
  const count = safeInteger(vault.configuredCount) ?? (vault.configured === true ? 1 : 0);
  const targets = `${count} target${count === 1 ? "" : "s"}`;
  // With path confirmation switched off the bridge acts on a configured target
  // without a receipt, so "configured" already means "active".
  const activeWithoutReceipt = vault.configured === true && vault.confirmationRequired === false;
  const state = vault.confirmed === true || activeWithoutReceipt
    ? "ready"
    : vault.configured === true ? "degraded" : "unavailable";
  const summary = vault.confirmed === true
    ? `${targets} configured and confirmed. Mirroring is active.`
    : activeWithoutReceipt
      ? `${targets} configured; path confirmation is switched off, so mirroring is active without a confirm step.`
      : vault.configured === true
        ? `${targets} configured but not yet confirmed. Run the confirm step below.`
        : "No target configured yet. Adopt an existing one or create a new one.";
  const found = Number.isFinite(vault.candidates) && vault.candidates > 0
    ? `${vault.candidates} target${vault.candidates === 1 ? "" : "s"} detected on this machine.`
    : "No target detected on this machine.";
  const rows = asArray(vault.commands).filter((entry) => asObject(entry)).map((entry) => (
    `<tr><th scope="row"><code>${safeText(entry.command)}</code></th><td>${safeText(entry.purpose)}</td></tr>`
  )).join("");
  return `<section class="panel" aria-labelledby="obsidian-title">
<div class="section-heading"><div><h2 id="obsidian-title">Obsidian Target</h2>
<p>${escapeHtml(summary)} ${escapeHtml(found)} Paths are deliberately not shown here &mdash; run the detect command to see them on your own machine. Changing the target happens through the CLI: the confirmation is a one-time, identity-bound step, so a single click on a web page must not be able to bind a target.</p></div>
${renderBadge(state)}</div>
<div class="table-wrap"><table><thead><tr><th scope="col">Command</th><th scope="col">What it does</th></tr></thead><tbody>${rows}</tbody></table></div>
</section>`;
}

function renderCredentials(value) {
  const credentials = asObject(value);
  const rows = CREDENTIAL_UI_DEFINITIONS.map(([key, label, defaultPath, purpose]) => {
    const credential = asObject(credentials[key]);
    const status = stateName(credential.status);
    const rawSource = typeof credential.source === "string" && credential.source ? credential.source : null;
    // A host-routed capability is not missing anything, so it must not wear the
    // "missing" badge: the source becomes the status and the column explains it.
    const source = rawSource === "host_route"
      ? "OpenClaw default route"
      : rawSource === "env_default"
        ? "environment (default variable)"
        : rawSource;
    // Show where the key actually is, not where it could have been: a Cohere
    // key in `reranker.apiKeyEnv` used to be labelled `reranker.apiKey`, which
    // sent the reader to the wrong config line.
    const resolvedPath = typeof credential.path === "string" && credential.path ? credential.path : defaultPath;
    // With the default variable there is no config line to point at; name the
    // variable instead so the reader knows where the key was found.
    const path = rawSource === "env_default" ? `env ${resolvedPath}` : resolvedPath;
    // Purpose and explanations are text, not title attributes: a hover reaches
    // neither the keyboard nor most screen readers.
    return `<tr>`
      + `<th scope="row"><span class="cred-label">${escapeHtml(label)}</span>`
      + `<span class="feature-purpose">${escapeHtml(purpose)}</span>`
      + `<code class="hint">${escapeHtml(path)}</code></th>`
      + `<td>${renderBadge(rawSource === "host_route" ? "host_route" : credential.status)}</td>`
      + `<td>${safeText(source, status === "not_required" ? "no key needed" : "not configured")}</td>`
      + `</tr>`;
  }).join("");
  const statusLegend = Object.entries(CREDENTIAL_STATUS_HELP)
    .map(([name, text]) => `<dt>${escapeHtml(name)}</dt><dd>${escapeHtml(text)}</dd>`).join("");
  const sourceLegend = Object.entries(CREDENTIAL_SOURCE_HELP)
    .map(([name, text]) => `<dt>${escapeHtml(name)}</dt><dd>${escapeHtml(text)}</dd>`).join("");
  return `<section class="panel" aria-labelledby="credentials-title">
<div class="section-heading"><div><h2 id="credentials-title">Credential Readiness</h2>
<p>Readiness only &mdash; values and references are never shown, not even redacted. To change a key, edit the listed config path or manage it under OpenClaw Secrets; this tab is read-only by design.</p></div>
<a class="button-link" href="/secrets">OpenClaw Secrets</a></div>
<div class="table-wrap"><table><thead><tr><th scope="col">Capability</th><th scope="col">Status</th><th scope="col">Source</th></tr></thead><tbody>${rows}</tbody></table></div>
<details class="legend"><summary>What status and source mean</summary>
<dl><dt class="legend-group">Status</dt><dd></dd>${statusLegend}<dt class="legend-group">Source</dt><dd></dd>${sourceLegend}</dl>
</details>
</section>`;
}

function renderEmbeddingDimensionPlanner(values) {
  const profiles = asArray(values).filter((entry) => asObject(entry));
  const cards = profiles.map((profile) => {
    const selected = safeInteger(profile.selectedDimensions);
    const presets = asArray(profile.presets).filter((value) => safeInteger(value) !== null);
    let control;
    if (presets.length === 0) {
      control = "<p><strong>Runtime probe required.</strong> No dimensions are guessed for this model.</p>";
    } else {
      const options = presets.map((dimension) => {
        const isSelected = selected === dimension;
        const suffix = profile.mode === "fixed"
          ? " (fixed)"
          : dimension === profile.defaultDimensions
            ? " (automatic default)"
            : "";
        return `<option value="${dimension}"${isSelected ? " selected" : ""}>${dimension}${suffix}</option>`;
      }).join("");
      control = `<label for="dimension-${safeText(profile.id)}">Verified presets</label><select id="dimension-${safeText(profile.id)}" aria-label="Dimensions for ${safeText(profile.model)}">${options}</select>`;
    }
    const license = profile.commercialUse === false && profile.license
      ? `<p class="model-license"><strong>License:</strong> ${safeText(profile.license)} — local use is non-commercial only.</p>`
      : "";
    const selectionRule = profile.presetOnly === true ? " Only the listed dimensions are valid." : "";
    const recommended = profile.model === RECOMMENDED_EMBEDDING_MODEL && profile.current !== true
      ? renderBadge("recommended")
      : "";
    return `<article class="card"><div class="card-heading"><h3>${safeText(profile.model)}</h3>${renderBadge(profile.current === true ? "current" : profile.mode)}${recommended}</div><p><code>${safeText(profile.provider)}</code></p>${control}<p>Allowed range: ${profile.minDimensions === null ? "probe result" : `${safeText(profile.minDimensions)}–${safeText(profile.maxDimensions)}`}.${selectionRule} Every migration still validates a real returned vector.</p>${license}</article>`;
  }).join("");
  const current = profiles.find((profile) => profile.current === true);
  const migrationAdvice = current && current.model !== RECOMMENDED_EMBEDDING_MODEL
    ? `<div class="notice"><strong>Recommended for existing installs: migrate to JinaAI v5 Text Nano.</strong> In the PLUR1BUS lab test on real memory cards it ranked level with Jina v3, separated hits from noise more clearly, embedded cards three times faster and needed half the memory. Prepare the <code>jina-v5-nano-768</code> target under Model Preparation, then run the re-embedding migration below: dry run, copy, and a separate switch. Nothing changes until you switch, and the previous generation stays for rollback.</div>`
    : "";
  return `<section class="panel" aria-labelledby="embedding-dimension-planner-title"><div class="section-heading"><div><h2 id="embedding-dimension-planner-title">Embedding Dimension Planner</h2><p>Model-dependent choices for re-embedding. JinaAI v3 and JinaAI v5 Text Nano are embedding models; the separate JinaAI and BGE rerankers do not define memory-vector dimensions.</p></div></div>${migrationAdvice}<div class="grid grid-3">${cards || "<p class=\"empty\">No verified dimension profiles are available.</p>"}</div><div class="notice"><strong>Read-only planning controls.</strong> Apply a target only through the confirmed operator-admin re-embedding action. A reload restores the persisted active or migration state.</div></section>`;
}

/** The embedding model the installer proposes since 7.12.0, after the lab test. */
const RECOMMENDED_EMBEDDING_MODEL = "jinaai/jina-embeddings-v5-text-nano-retrieval";

const EMBEDDING_PROFILE_CHOICES = Object.freeze([
  Object.freeze({ id: "jina-v5-nano-768", label: "JinaAI v5 Text Nano, 768 dimensions", detail: "Recommended. Level with v3 on ranking in the lab test, clearer separation from noise, three times the migration speed, half the memory. Non-commercial license, must be acknowledged." }),
  Object.freeze({ id: "jina-v5-nano-512", label: "JinaAI v5 Text Nano, 512 dimensions", detail: "The economical width of the recommended model. Non-commercial license." }),
  Object.freeze({ id: "jina-v3-multilingual-1024", label: "JinaAI v3 multilingual, 1024 dimensions", detail: "Kept for existing installs; 89 languages, largest vectors. Non-commercial license." }),
  Object.freeze({ id: "jina-v3-multilingual-512", label: "JinaAI v3 multilingual, 512 dimensions", detail: "Kept for existing installs. Non-commercial license, must be acknowledged." }),
  Object.freeze({ id: "e5-multilingual-384", label: "E5 multilingual, 384 dimensions", detail: "Small, keyless, commercially usable; weakest separation of hits from noise." }),
  Object.freeze({ id: "embeddinggemma-2-768", label: "EmbeddingGemma 2, 768 dimensions", detail: "Apache-2.0, commercially usable, 8K context, about 350 MB. The default for newly created stores that choose no provider." }),
  Object.freeze({ id: "embeddinggemma-2-256", label: "EmbeddingGemma 2, 256 dimensions", detail: "The economical width of EmbeddingGemma 2 (three times smaller vectors, small quality loss). Apache-2.0." }),
]);

function renderEmbeddingProfileSwitch(write, preparation) {
  if (!write.embedding) return "";
  const active = asObject(preparation).profileId;
  const options = EMBEDDING_PROFILE_CHOICES.map((choice) => {
    const label = `<span class="switch-label">${escapeHtml(choice.label)}</span><span class="switch-detail">${escapeHtml(choice.detail)}</span>`;
    if (choice.id === active) return `<li class="switch-option is-current">${label}${renderBadge("current")}</li>`;
    const license = choice.id.startsWith("jina-")
      ? `<input type="hidden" name="accept_license" value="yes">`
      : "";
    return `<li class="switch-option">${label}`
      + `${formStart(write, "embedding.profile")}`
      + `<input type="hidden" name="profile" value="${escapeHtml(choice.id)}">${license}`
      + `<button type="submit">Prepare</button></form></li>`;
  }).join("");
  return `<div class="notice"><strong>Choosing a target only prepares it.</strong> The download is verified against pinned hashes, and nothing in your memory changes until the migration below is run. Selecting a JinaAI target records the non-commercial license acknowledgement.</div>
<ul class="switch-list">${options}</ul>`;
}

const DECISION_ERRORS = {
  size_mismatch: "Dateigröße stimmt nicht",
  sha256_mismatch: "SHA-256 stimmt nicht",
  unsafe_redirect: "Unsichere Weiterleitung",
  unsafe_archive: "Unsicherer Archiveintrag",
  unsafe_artifact: "Unsicherer Dateipfad",
  artifact_invalid: "Dateien fehlen oder sind beschädigt",
  download_http: "Downloadserver hat die Anfrage abgelehnt",
  download_idle_timeout: "60 Sekunden ohne Antwort oder Daten",
  download_timeout: "Zeitlimit für den Download erreicht",
  download_failed: "Download oder Entpacken fehlgeschlagen",
  state_invalid: "Gespeicherter Status ist ungültig",
  health_timeout: "Der Modellserver wurde nicht rechtzeitig bereit",
  runtime_exit: "Modellserver beendet",
  runtime_start_failed: "Modellserver konnte nicht gestartet werden",
};

function renderDecisionModelStatus(model) {
  if (model.runtimeState === "running") return "läuft";
  if (model.runtimeState === "starting") return "startet";
  if (model.runtimeState === "restarting") return "Neustart geplant";
  if (model.state === "failed" || model.runtimeState === "failed") {
    const code = model.runtimeError || model.errorCode;
    const message = Object.hasOwn(DECISION_ERRORS, code) ? DECISION_ERRORS[code] : "Unbekannter Fehler";
    return `Fehler (${message})${model.runtimeState === "failed" ? ". Die Erkennung verwendet den Zeitparser." : ""}`;
  }
  if (model.state === "downloading") {
    const pct = Math.floor(100 * (safeInteger(model.bytesCompleted, 0) / (safeInteger(model.bytesTotal, 1) || 1)));
    return `lädt ${Math.min(pct, 100)} % (${formatBytes(model.bytesCompleted)} von ${formatBytes(model.bytesTotal)})`;
  }
  if (model.state === "validating") return "wird geprüft";
  if (model.state === "ready") return "bereit";
  if (model.state === "interrupted") return "unterbrochen";
  return "nicht geladen";
}

function renderReminderDecision(value, write) {
  if (!value) return "";
  const modeLabels = { auto: "Automatisch", jev: "Eigener Server", typesafe: "Jev (TypeSafe)", custom: "Eigener Server",
    local: "Lokales Modell", parser: "Zeitparser" };
  const labels = name => Object.hasOwn(modeLabels, name) ? modeLabels[name] : "—";
  const canWrite = value.writable === true && write.mode === "all";
  const models = asArray(value.models);
  const ready = models.filter(model => model.state === "ready");
  const selected = ready.find(model => model.id === value.selectedModel) ?? ready[0];
  const downloadBusy = models.some(model => ACTIVE_MODEL_PREPARATION_STATES.has(model.state));
  const mode = value.mode === "jev" && !value.customConfigured ? "typesafe" : value.mode;
  const options = ["auto", "typesafe", "local", "parser", ...(mode === "jev" ? ["jev"] : [])].map(choice =>
    `<option value="${choice}"${choice === mode ? " selected" : ""}${choice === "local" && !selected ? " disabled" : ""}>${labels(choice)}</option>`).join("");
  const modelOptions = (ready.length ? ready : models).map(model =>
    `<option value="${safeText(model.id)}"${model.id === (selected?.id ?? value.selectedModel) ? " selected" : ""}>${safeText(model.label)}</option>`).join("");
  const selection = canWrite ? `${formStart(write, "reminderDecision.switch")}
    <label>Erkennung <select name="choice">${options}</select></label>
    <label>Lokales Modell <select name="model"${selected ? "" : " disabled"}>${modelOptions}</select></label>
    <label>CPU-Threads <input name="threads" type="number" min="1" max="1024" value="${safeText(value.threads)}"></label>
    <button type="submit">Übernehmen</button></form>` : "";
  const rows = models.map(model => {
    const id = safeText(model.id);
    const status = renderDecisionModelStatus(model);
    const license = typeof model.licenseUrl === "string" && model.licenseUrl.startsWith("https://huggingface.co/")
      ? `<a href="${escapeHtml(model.licenseUrl)}" target="_blank" rel="noopener noreferrer">${safeText(model.license)}</a>`
      : safeText(model.license);
    const acknowledge = model.requiresLicense && !model.acceptedAt
      ? '<label><input type="checkbox" name="accept_license" value="yes" required> Ich akzeptiere die LFM Open License v1.0.</label>' : "";
    const downloadable = canWrite && value.supported && !downloadBusy && model.state !== "ready";
    const removable = canWrite && value.supported && model.state !== "missing";
    const restartable = canWrite && value.supported && model.runtimeState === "failed";
    const modelField = `<input type="hidden" name="model" value="${id}">`;
    return `<tr><th scope="row">${safeText(model.label)}${model.id === "d1-2b" ? " (empfohlen)" : ""}</th>
      <td>${formatBytes(model.size)}</td><td>ca. ${safeText(model.seconds)} s je Nachricht, ggf. weitere ${safeText(model.timeSeconds)} s für den Termin</td>
      <td>${license}${model.requiresLicense ? " · Kommerzielle Nutzung nur unter 10 Mio. USD Jahresumsatz." : ""}</td>
      <td>${status}</td><td>${downloadable ? `${formStart(write, "reminderDecision.download")}${modelField}${acknowledge}
        <button type="submit">${model.state === "interrupted" ? "Fortsetzen" : "Herunterladen"}</button></form>` : ""}
        ${restartable ? `${formStart(write, "reminderDecision.restart")}<button type="submit">Neu starten</button></form>` : ""}
        ${removable ? `${formStart(write, "reminderDecision.remove")}${modelField}<button type="submit">Entfernen</button></form>` : ""}</td></tr>`;
  }).join("");
  return `<section class="panel" id="reminder-decision"><h2>Reminder-Erkennung</h2>
    <p>Auswahl: ${labels(mode)} · ${value.enabled ? "Aktiv: " + labels(value.route) : "Automatische Erfassung ausgeschaltet"}${value.typesafeAvailable ? "" : " · Kein TypeSafe-Schlüssel verfügbar"}</p>
    ${!value.supported ? '<p>Diese Plattform wird für die Modellverwaltung nicht unterstützt. Ein eigener Server ist über <code>reminders.jev.baseUrl</code> möglich.</p>' : ""}
    ${selection}
    <table><thead><tr><th>Modell</th><th>Download</th><th>Laufzeit (gemessen mit 6 Threads)</th><th>Lizenz</th><th>Status</th><th>Aktionen</th></tr></thead><tbody>${rows}</tbody></table>
  </section>`;
}

function renderModelPreparation(value, write = writeContext(null)) {
  const preparation = asObject(value);
  if (!preparation.state) {
    return `<section class="panel" aria-labelledby="model-preparation-title"><div class="section-heading"><div><h2 id="model-preparation-title">Model Preparation</h2><p>Select a pinned model/dimension profile in OpenClaw Config to download and validate it without changing the active vector space.</p></div>${renderBadge("not_configured")}</div><div class="notice"><strong>Safe default:</strong> no model is downloaded until a preparation profile is selected. <a href="/config">Choose a profile in OpenClaw Config</a>.</div>${renderEmbeddingProfileSwitch(write, preparation)}</section>`;
  }
  const bytesCompleted = safeInteger(preparation.bytesCompleted, 0);
  const bytesTotal = safeInteger(preparation.bytesTotal, 0);
  const displayedBytes = Math.min(bytesCompleted, bytesTotal);
  const artifactsCompleted = safeInteger(preparation.artifactsCompleted, 0);
  const artifactsTotal = safeInteger(preparation.artifactsTotal, 0);
  const progress = bytesTotal > 0
    ? `<div class="migration-progress"><div class="progress-heading"><strong>Verified download</strong><span>${formatBytes(displayedBytes)} of ${formatBytes(bytesTotal)}</span></div><progress aria-label="Local model download progress" value="${displayedBytes}" max="${bytesTotal}">${Math.floor((displayedBytes * 100) / bytesTotal)}%</progress><p>${artifactsCompleted} of ${artifactsTotal} immutable artifacts verified.</p></div>`
    : "";
  const licenseAcknowledgementRequired = preparation.errorCode
    === "non_commercial_license_acknowledgement_required";
  const licenseAcknowledged = ["downloading", "validating", "ready"].includes(preparation.state);
  const license = preparation.commercialUse === false
    ? licenseAcknowledgementRequired
      ? `<div class="notice"><strong>License acknowledgement required:</strong> ${safeText(preparation.license)} permits non-commercial use only. OpenClaw Config must record the explicit acknowledgement before download.</div>`
      : licenseAcknowledged
        ? `<div class="notice"><strong>Non-commercial license acknowledged:</strong> ${safeText(preparation.license)} applies to this prepared model.</div>`
        : `<div class="notice"><strong>Non-commercial model:</strong> ${safeText(preparation.license)} permits non-commercial use only. Download requires explicit acknowledgement in OpenClaw Config.</div>`
    : "";
  const suggestion = asObject(preparation.reembedding);
  let recommendation = "";
  if (suggestion.status === "recommended") {
    recommendation = `<div class="notice"><strong>Re-embedding dry-run recommendation:</strong> ${safeInteger(suggestion.rows, 0)} cards would require approximately ${formatBytes(suggestion.targetBytes)} in the isolated target generation. This recommendation does not start copying or switch the active model. Start the typed plan action only after review; application and ready-to-switch remain separately confirmed.</div>`;
  } else if (suggestion.status === "blocked_insufficient_disk") {
    recommendation = `<div class="notice"><strong>Re-embedding dry-run blocked:</strong> ${formatBytes(suggestion.requiredFreeBytes)} free space is required; ${formatBytes(suggestion.freeBytes)} is available. The active model remains unchanged.</div>`;
  } else if (suggestion.status === "empty_source") {
    recommendation = `<div class="notice"><strong>Empty memory generation:</strong> no cards require copying. A direct initialization is suggested but still requires an explicit operator confirmation.</div>`;
  } else if (suggestion.status === "not_required") {
    recommendation = `<div class="notice"><strong>No re-embedding required:</strong> the verified target fingerprint already matches the active embedding generation.</div>`;
  }
  const failure = preparation.errorCode
    ? `<div class="notice"><strong>Preparation diagnostic:</strong> <code>${safeText(preparation.errorCode)}</code>. The active model and existing memories were not changed.</div>`
    : "";
  return `<section class="panel" aria-labelledby="model-preparation-title">
<div class="section-heading"><div><h2 id="model-preparation-title">Model Preparation</h2><p>The selected local model is downloaded and hash-validated automatically. Model preparation cannot mutate LanceDB or activate a different dimension.</p></div>${renderBadge(preparation.state)}</div>
<dl><dt>Profile</dt><dd><code>${safeText(preparation.profileId)}</code></dd><dt>Model</dt><dd>${safeText(preparation.model)}</dd><dt>Revision</dt><dd><code>${safeText(preparation.revision)}</code></dd><dt>Dimensions</dt><dd>${safeText(preparation.dimensions)}</dd><dt>Target fingerprint</dt><dd><code>${safeText(preparation.targetFingerprintId, "pending validation")}</code></dd></dl>
${progress}${license}${failure}${recommendation}${renderEmbeddingProfileSwitch(write, preparation)}
<p><a href="/config">Change the preparation profile</a>. A changed profile restarts only this resumable preparation stage.</p>
</section>`;
}

function renderMigrationProgress(migration) {
  const processed = safeInteger(migration.processed);
  const total = safeInteger(migration.total);
  if (processed === null || total === null || total === 0) return "";
  const displayProcessed = Math.min(processed, total);
  const percent = Math.floor((displayProcessed * 100) / total);
  return `<div class="migration-progress"><div class="progress-heading"><strong>Checkpoint progress</strong><span>${percent}%</span></div><progress aria-label="Re-embedding checkpoint progress" value="${displayProcessed}" max="${total}">${percent}%</progress><p>${displayProcessed} of ${total} cards copied into the isolated target generation.</p></div>`;
}

function renderReembeddingSwitch(write, workflow, preparation) {
  if (!write.embedding) return "";
  const migration = asObject(asObject(workflow).migration);
  const prep = asObject(preparation);
  const state = stateName(migration.state);
  const ready = prep.state === "ready" && typeof prep.targetFingerprintId === "string" && prep.targetFingerprintId;
  const step = (action, label, note) => `${formStart(write, action)}`
    + `<input type="hidden" name="migration" value="${escapeHtml(migration.id || "")}">`
    + `<button type="submit">${escapeHtml(label)}</button></form><p class="hint">${escapeHtml(note)}</p>`;
  if (!migration.id || ["completed", "failed", "rolled_back"].includes(state)) {
    if (!ready) {
      return `<p class="hint">A dry run needs a prepared and verified target. Choose one under Model Preparation first.</p>`;
    }
    return `<div class="switch-actions">${step("reembedding.plan", "Start dry run", "Counts the cards, estimates the space, and validates the target. Copies nothing and switches nothing.")}</div>`;
  }
  if (state === "planned") {
    return `<div class="switch-actions">${step("reembedding.apply", "Start the copy", "Copies every card into an isolated target generation, with checkpoints. The active model stays untouched until you switch.")}</div>`;
  }
  if (["validating", "ready_to_switch"].includes(state)) {
    return `<div class="switch-actions">${step("reembedding.switch", "Switch the active model", "Points recall at the new generation. The old generation is kept for rollback.")}</div>`;
  }
  if (state === "running") {
    return `<p class="hint">The copy is running. This page refreshes itself while it does.</p>`;
  }
  return `<p class="hint">No action is offered for the state <code>${escapeHtml(state)}</code>. Use the CLI for rollback and repair.</p>`;
}

function renderReembeddingWorkflow(value, write = writeContext(null), preparation = null) {
  const workflow = asObject(value);
  const migration = asObject(workflow.migration);
  const refreshSeconds = activeReembeddingRefreshSeconds(workflow);
  const steps = asArray(workflow.steps)
    .filter((entry) => asObject(entry))
    .map((entry) => `<li class="workflow-step"><span>${safeText(entry.label)}</span>${renderBadge(entry.state)}</li>`)
    .join("");
  const migrationDetails = migration.id
    ? `<dl class="migration-details"><dt>Migration</dt><dd><code>${safeText(migration.id)}</code></dd><dt>State</dt><dd>${renderBadge(migration.state)}</dd><dt>Progress</dt><dd>${safeInteger(migration.processed, 0)} / ${safeInteger(migration.total, 0)} cards</dd><dt>Target dimensions</dt><dd>${safeText(migration.targetDimensions)}</dd><dt>Target fingerprint</dt><dd><code>${safeText(migration.targetFingerprint)}</code></dd><dt>Estimate</dt><dd>${formatBytes(migration.estimatedBytes)}</dd><dt>Checkpoint bytes</dt><dd>${formatBytes(migration.checkpointBytes)}</dd></dl>`
    : "<p class=\"empty\">No active re-embedding migration.</p>";
  return `<section class="panel" aria-labelledby="reembedding-workflow-title">
<div class="section-heading"><div><h2 id="reembedding-workflow-title">Re-Embedding Workflow</h2><p>Dry run, estimate, target validation, checkpointed copy, controlled switch, and rollback planning.</p></div>${renderBadge(workflow.mutationSurface)}</div>
<div class="notice"><strong>No silent dimension change.</strong> A target fingerprint must pass the confirmed operator-admin workflow before a runtime switch.</div>
<ol class="workflow">${steps || "<li class=\"workflow-step\">Workflow status is not available.</li>"}</ol>${migrationDetails}${renderMigrationProgress(migration)}${refreshSeconds ? `<p class="refresh-status" role="status">Auto-refresh is active while the migration runs (every ${refreshSeconds} seconds). <a href="${CONTROL_UI_PATH}">Refresh now</a>.</p>` : ""}
${renderReembeddingSwitch(write, workflow, preparation)}
<p>${write.embedding
      ? "The confirmation token that binds each step stays inside the Gateway; your second click is the confirmation. Rollback and repair remain CLI-only."
      : "Use the authenticated PLUR1BUS re-embedding Gateway/session action or CLI for mutations; this tab remains read-only."}</p>
</section>`;
}

// Nine panels and several screens of scrolling: a sticky row of anchors is
// the cheapest way to make any of them one click away. No script involved.
const JUMP_TARGETS = Object.freeze([
  ["memory-health-title", "Health"],
  ["operations-title", "Capacity"],
  ["workspace-matrix-title", "Workspaces"],
  ["feature-controls-title", "Features"],
  ["temperament-title", "Temperament"],
  ["llm-tasks-title", "LLM Tasks"],
  ["skill-workshop-title", "Skills"],
  ["obsidian-title", "Obsidian"],
  ["credentials-title", "Credentials"],
  ["embedding-dimension-planner-title", "Dimensions"],
  ["model-preparation-title", "Preparation"],
  ["reembedding-workflow-title", "Re-Embedding"],
]);

function renderJumpBar(status) {
  const hasMatrix = asArray(asObject(status.featureModels).agents).length > 0;
  const hasTemperaments = asArray(asObject(status.temperaments).agents).length > 0;
  const links = JUMP_TARGETS.filter(([id]) => (hasMatrix || id !== "llm-tasks-title") && (hasTemperaments || id !== "temperament-title"))
    .map(([id, label]) => `<a href="#${id}">${escapeHtml(label)}</a>`).join("");
  return `<nav class="jump" aria-label="Sections">${links}</nav>`;
}

function renderProjection(projection, nowMs = Date.now(), rawWrite = null, view = {}) {
  const status = asObject(projection);
  const write = writeContext(rawWrite);
  const pending = pendingContext(status, nowMs);
  const refreshSeconds = dashboardRefreshSeconds(status);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ""}
<title>PLUR1BUS operator dashboard</title>
<style>
/* The tab is an iframe with an opaque origin: it cannot read the host's
   stylesheet and receives no theme message. The Control UI tokens are copied
   here under their own names, dark first like the host, light on the OS
   setting, which is what the host's default "system" mode follows too. */
:root {
  color-scheme: dark;
  --bg: #0e1015; --panel: #0e1015; --panel-strong: #191c24; --card: #161920; --bg-elevated: #191c24;
  --text: #bcbcc0; --text-strong: #f4f4f5; --muted: #8b8b94;
  --accent: #ff5c5c; --accent-hover: #ff7070; --accent-subtle: #ff5c5c1a;
  --border: #1e2028; --border-strong: #2e3040;
  --ok: #22c55e; --warn: #f59e0b; --danger: #f87171; --info: #60a5fa;
  --radius: 10px; --radius-sm: 6px; --radius-full: 9999px;
  --shadow-sm: 0 1px 2px #00000040;
  --font-body: "Instrument Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, "SF Mono", Menlo, Monaco, Consolas, monospace;
}
@media (prefers-color-scheme: light) {
  :root {
    color-scheme: light;
    --bg: #faf9f7; --panel: #faf9f7; --panel-strong: #f4f1ec; --card: #fff; --bg-elevated: #fff;
    --text: #403c35; --text-strong: #211e1a; --muted: #6e6960;
    --accent: #bd4531; --accent-hover: #a83c29; --accent-subtle: #bd453114;
    --border: #e8e4dc; --border-strong: #d6d0c5;
    --ok: #166534; --warn: #92400e; --danger: #b91c1c; --info: #1d4ed8;
    --shadow-sm: 0 1px 2px #3c2a180d;
  }
}
* { box-sizing: border-box; }
body { margin: 0; padding: 18px 20px 32px; background: var(--bg); color: var(--text); font: 400 14px/1.55 var(--font-body); letter-spacing: -.01em; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
main { max-width: 1180px; margin: auto; }
h1 { margin: 0; color: var(--accent); font-size: 22px; font-weight: 650; letter-spacing: -.03em; line-height: 1.2; }
h2 { margin: 0; color: var(--text-strong); font-size: 15px; font-weight: 600; letter-spacing: -.02em; }
h3 { margin: 0 0 8px; color: var(--text-strong); font-size: 13px; font-weight: 600; letter-spacing: -.01em; }
p { margin: 6px 0; color: var(--muted); font-size: 13px; line-height: 1.5; }
a { color: var(--accent); text-decoration: none; } a:hover { color: var(--accent-hover); text-decoration: underline; }
code { font-family: var(--font-mono); font-size: .92em; padding: 1px 5px; border-radius: var(--radius-sm); background: color-mix(in srgb, var(--text) 9%, transparent); color: var(--text-strong); overflow-wrap: anywhere; }
strong { color: var(--text-strong); font-weight: 600; }
.hero, .section-heading, .card-heading { display: flex; gap: 12px; align-items: flex-start; justify-content: space-between; }
.hero { margin-bottom: 14px; } .hero p { margin-top: 4px; }
.panel { margin: 14px 0; padding: 14px 16px; background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); }
.card { padding: 12px; background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-sm); }
.notice { margin-top: 12px; padding: 10px 12px; background: var(--panel-strong); border: 1px solid var(--border); border-radius: var(--radius); font-size: 13px; }
.notice ul { margin: 6px 0 0 18px; padding: 0; }
.grid { display: grid; gap: 12px; margin-top: 12px; } .grid-2 { grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr)); } .grid-3 { grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); }
.badge { display: inline-flex; align-items: center; gap: 5px; padding: 3px 10px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--panel-strong); color: var(--text); font-size: 12px; font-weight: 500; white-space: nowrap; }
/* The wording on the badge carries the meaning; colour only echoes it. */
.badge-ready, .badge-enabled, .badge-complete, .badge-configured { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 45%, transparent); background: color-mix(in srgb, var(--ok) 12%, transparent); }
.badge-degraded, .badge-current, .badge-attention, .badge-missing { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, transparent); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.badge-failed, .badge-disabled, .badge-unavailable { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 45%, transparent); background: color-mix(in srgb, var(--danger) 12%, transparent); }
.badge-not_required, .badge-optional { color: var(--muted); }
.badge-host_route { color: var(--info); border-color: color-mix(in srgb, var(--info) 45%, transparent); background: color-mix(in srgb, var(--info) 12%, transparent); }
dl { display: grid; grid-template-columns: minmax(7rem, auto) 1fr; gap: 4px 12px; margin: 0; font-size: 13px; } dt { color: var(--muted); } dd { margin: 0; min-width: 0; color: var(--text); }
.count-list { list-style: none; margin: 0; padding: 0; font-size: 13px; } .count-list li { display: flex; justify-content: space-between; gap: 12px; padding: 3px 0; border-bottom: 1px solid var(--border); } .count-list li:last-child { border-bottom: 0; }
.table-wrap { overflow-x: auto; } table { border-collapse: collapse; width: 100%; margin-top: 10px; font-size: 13px; }
th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
thead th { color: var(--muted); font-size: 12px; font-weight: 500; letter-spacing: .04em; text-transform: uppercase; }
tbody tr:hover td, tbody tr:hover th { background: color-mix(in srgb, var(--text) 4%, transparent); }
th[scope="row"] { font-weight: 600; color: var(--text-strong); }
.workflow { list-style: none; padding: 0; margin: 12px 0; display: grid; gap: 6px; }
.workflow-step { display: flex; justify-content: space-between; gap: 12px; padding: 8px 10px; border-left: 3px solid var(--border-strong); background: var(--card); border-radius: var(--radius-sm); }
.migration-progress { margin-top: 12px; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); }
.progress-heading { display: flex; justify-content: space-between; gap: 12px; }
progress { width: 100%; height: 10px; margin-top: 8px; accent-color: var(--accent); }
.refresh-status { margin-top: 12px; }
.card-list { list-style: none; padding: 0; }
.feature-card { display: flex; flex-direction: column; gap: 4px; }
.feature-purpose { margin: 0; color: var(--text); }
.feature-note { margin: 0; font-size: 12.5px; } .feature-note .label { color: var(--muted); }
.feature-models { min-width: 0; margin: 10px 0 0; padding: 8px; border: 1px solid var(--border); border-radius: var(--radius-sm); }
.feature-models legend { padding: 0 4px; color: var(--muted); font-size: 12px; }
/* In a 14rem card the reranker-style row has no room: stack label, text and button. */
.switch-stack .switch-option { flex-direction: column; align-items: stretch; gap: 4px; }
.switch-stack .switch-option .badge, .switch-stack .switch-form { align-self: flex-end; }
.jump { position: sticky; top: 0; z-index: 2; display: flex; flex-wrap: wrap; gap: 4px 6px; margin: 0 0 12px; padding: 8px 0; background: var(--bg); border-bottom: 1px solid var(--border); }
.jump a { padding: 3px 9px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--panel-strong); color: var(--text); font-size: 12px; font-weight: 500; white-space: nowrap; }
.jump a:hover { color: var(--text-strong); border-color: var(--border-strong); text-decoration: none; }
/* Fixed layout: the agent columns share the width evenly instead of growing
   with the longest option text, so three agents fit without a scrollbar. */
.matrix table { margin-top: 0; table-layout: fixed; min-width: 38rem; } .matrix th[scope="col"] { text-transform: none; letter-spacing: 0; font-size: 13px; color: var(--text-strong); font-weight: 600; overflow-wrap: anywhere; }
.matrix th .hint { display: block; font-weight: 400; text-transform: none; letter-spacing: 0; }
.matrix th[scope="row"] { width: 11rem; }
.matrix td { min-width: 0; }
.matrix td form { display: flex; gap: 6px; align-items: center; margin: 0; }
.matrix select { flex: 1 1 auto; width: 100%; min-width: 0; max-width: 100%; min-height: 32px; padding: 4px 6px; font: inherit; font-size: 13px; color: var(--text-strong); background: var(--panel-strong); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }
.matrix td button { padding: 4px 10px; font-size: 12px; }
.notice-pending { border-color: color-mix(in srgb, var(--warn) 45%, transparent); }
.pending-mark { display: inline-block; margin-left: 6px; padding: 1px 7px; border: 1px solid color-mix(in srgb, var(--warn) 45%, transparent); border-radius: var(--radius-full); background: color-mix(in srgb, var(--warn) 12%, transparent); color: var(--warn); font-size: 11px; font-weight: 600; vertical-align: middle; }
.health-reason { margin-top: 6px; color: var(--text); }
.host-default { margin-top: 12px; padding: 10px 12px; border: 1px solid var(--border-strong); border-radius: var(--radius); background: var(--panel-strong); }
.host-default h3 { margin-bottom: 2px; }
.agent-tabs { display: flex; flex-wrap: wrap; gap: 6px; align-items: baseline; margin-top: 12px; }
.agent-tab { padding: 3px 10px; border: 1px solid var(--border); border-radius: var(--radius-full); background: var(--panel-strong); color: var(--text); font-size: 12.5px; font-weight: 500; }
.agent-tab:hover { color: var(--text-strong); border-color: var(--border-strong); text-decoration: none; }
.agent-tab.is-current { color: var(--text-strong); border-color: color-mix(in srgb, var(--ok) 45%, transparent); background: color-mix(in srgb, var(--ok) 12%, transparent); }
.matrix .inherit { display: block; margin-top: 4px; font-size: 12px; }
.headroom { display: inline-flex; align-items: center; gap: 8px; white-space: nowrap; } .headroom progress { width: 7rem; margin: 0; }
.headroom.is-warning { color: var(--warn); } .headroom.is-critical { color: var(--danger); }
.headroom.is-warning progress { accent-color: var(--warn); } .headroom.is-critical progress { accent-color: var(--danger); }
.runtime-list li { display: grid; grid-template-columns: minmax(9rem, auto) 1fr auto; gap: 8px; align-items: baseline; }
.runtime-label { color: var(--muted); font-size: 12.5px; }
.settings { display: grid; gap: 6px; margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--border); }
.settings-wide { margin: 0 0 12px; padding: 0; border: 0; }
.setting-row { display: grid; gap: 4px; } .setting-row label { font-size: 12.5px; color: var(--text-strong); font-weight: 600; }
.setting-row label .hint { display: block; font-weight: 400; }
.setting-row form { margin: 0; }
.setting-field { display: flex; gap: 6px; align-items: center; }
.setting-field select, .setting-field input { flex: 1 1 auto; width: 100%; min-width: 0; min-height: 32px; padding: 4px 6px; font: inherit; font-size: 13px; color: var(--text-strong); background: var(--panel-strong); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); }
.setting-field button { padding: 4px 10px; font-size: 12px; }
.setting-field output { white-space: nowrap; font-variant-numeric: tabular-nums; }
.matrix .cell-edit { margin-left: 6px; font-size: 12px; white-space: nowrap; }
.matrix-tasks { margin-top: 12px; } .matrix-tasks summary { cursor: pointer; font-weight: 600; color: var(--text-strong); padding: 4px 0; }
.matrix-tasks[open] summary { margin-bottom: 8px; }
.summary { font-variant-numeric: tabular-nums; color: var(--text-strong); font-weight: 600; }
.hint { font-size: 12px; color: var(--muted); }
.cred-label { display: block; }
th[scope="row"] .feature-purpose { display: block; font-weight: 400; color: var(--muted); max-width: 34rem; }
th[scope="row"] .hint { display: block; }
.legend { margin-top: 14px; font-size: 13px; }
.legend summary { cursor: pointer; font-weight: 600; color: var(--text-strong); padding: 4px 0; }
.legend dl { margin-top: 8px; grid-template-columns: minmax(6rem, auto) 1fr; }
.legend .legend-group { grid-column: 1 / -1; margin-top: 8px; color: var(--text-strong); font-weight: 600; }
.empty { font-style: italic; } .button-link { white-space: nowrap; }
.card-wide { grid-column: 1 / -1; }
.skill-group { margin-top: 12px; } .skill-group h3 { margin-bottom: 4px; } .skill-group h4 { margin: 10px 0 6px; color: var(--muted); font-size: 12px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; }
.skill-card { display: flex; flex-direction: column; gap: 6px; }
.skill-card dl { grid-template-columns: minmax(6rem, auto) 1fr; font-size: 12.5px; }
.skill-card details { margin-top: 4px; font-size: 13px; } .skill-card summary { cursor: pointer; color: var(--text-strong); font-weight: 600; }
.skill-card pre { margin: 6px 0 0; padding: 8px 10px; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.5 var(--font-mono); background: var(--panel-strong); border: 1px solid var(--border); border-radius: var(--radius-sm); }
.skill-card ul { margin: 6px 0 0 18px; padding: 0; }
.skill-benefit { margin: 0; color: var(--text); } .skill-benefit .label { color: var(--muted); }
.skill-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; } .skill-actions form { margin: 0; }
.button-secondary { background: var(--panel-strong); color: var(--text-strong); } .button-secondary:hover { background: var(--border-strong); }
.badge-pending_review, .badge-activation_partial { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 45%, transparent); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.badge-active { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 45%, transparent); background: color-mix(in srgb, var(--ok) 12%, transparent); }
.switch-list { list-style: none; margin: 12px 0 0; padding: 0; display: grid; gap: 6px; }
.switch-option { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--panel-strong); }
.switch-option.is-current { border-color: color-mix(in srgb, var(--ok) 45%, transparent); }
.switch-label { display: block; color: var(--text-strong); font-weight: 600; font-size: 13px; }
.switch-detail { display: block; color: var(--muted); font-size: 12px; }
.switch-form { margin: 0; }
.row-form { display: inline-flex; align-items: center; margin: 0; }
.row-form button { padding: 2px 8px; font-size: 12px; font-weight: 500; }
.row-tail { display: inline-flex; align-items: center; gap: 10px; }
.row-note { font-size: 12px; color: var(--muted); white-space: nowrap; }
.switch-actions { margin-top: 12px; display: grid; gap: 6px; }
button { font: inherit; font-weight: 600; padding: 6px 14px; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--accent); color: #fff; cursor: pointer; white-space: nowrap; }
button:hover { background: var(--accent-hover); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.notice-result { border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
a:focus-visible, [tabindex]:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-sm); }
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
</style>
</head>
<body>
<main>
<header class="hero"><div><h1>PLUR1BUS</h1><p>Operator dashboard for isolated, long-term memory.</p></div>${renderBadge(status.schemaVersion === 2 ? "ready" : "unavailable")}</header>
${renderJumpBar(status)}
${renderResultBanner(write)}
${renderPendingNotice(pending, nowMs)}
<section class="notice">${write.mode === "off"
      ? "<strong>Read-only control tab.</strong> The published OpenClaw tab grants only read scope. Use <a href=\"/config\">OpenClaw Config</a>, <a href=\"/secrets\">OpenClaw Secrets</a>, and the typed authenticated PLUR1BUS actions for changes."
      : `<strong>Switching is enabled on this tab.</strong> <code>controlUi.writeActions</code> is set to <code>${escapeHtml(write.mode)}</code>, so this page can change the running configuration. ${write.mode === "all" ? "The Capture card also manages the Jev key. " : ""}Other secrets are managed under <a href="/secrets">OpenClaw Secrets</a>.`}</section>
${renderMemoryHealth(status.memoryHealth, status.providers, status.features, nowMs, write, status.healthWatch)}
${renderOperations(status.operations, nowMs)}
${renderWorkspaceMatrix(status.workspaceMatrix)}
${renderFeatureControls(status.featureCards, status.captureChunking, status.settings, write, pending, status.supersessionRecall)}
${renderChatModels(status.chatModels, write)}
${renderCompactionModels(status.compactionModels, write)}
${renderAgentTemperaments(status.temperaments, write, pending)}
${renderLlmTaskMatrix(status.featureModels, status.settings, write, pending, view)}
${renderSubagentModels(status.subagentModels, write)}
${renderSkillWorkshop(status.skillWorkshop, write)}
${renderObsidianVault(status.obsidianVault)}
${renderCredentials(status.credentials)}
${renderEmbeddingDimensionPlanner(status.embeddingDimensionProfiles)}
${renderReminderDecision(status.reminderDecision, write)}
${renderModelPreparation(status.modelPreparation, write)}
${renderReembeddingWorkflow(status.reembeddingWorkflow, write, status.modelPreparation)}
</main>
${renderSubmitScript(write)}</body>
</html>`;
}

// The host's plugin tab is an iframe sandboxed with allow-scripts only. The
// browser refuses a native form submission there ("the 'allow-forms'
// permission is not set"), so every switch on this page would silently do
// nothing. This script posts the form with fetch instead: same fields plus
// `via=fetch`, cookie included, response ignored (no-cors), then the page
// navigates itself to show the stored result. The single-use token still
// guards the request. Read-only pages carry no script at all.
function renderSubmitScript(write) {
  if (write.mode === "off" || !write.nonce) return "";
  // In a sandboxed frame the browser refuses the submission BEFORE it fires
  // the submit event (HTML form submission algorithm), so a submit listener
  // never runs there. The click on the submit button is what gets intercepted.
  // The host authenticates a sandboxed frame's fetch only as GET with the tab
  // cookie (a POST from the opaque origin is answered 401), so the action
  // travels in the query string. Credentials use the native plugin entry's
  // narrow parent-frame relay to operator.write Gateway RPC instead.
  return `<script nonce="${escapeHtml(write.nonce)}">(function () {
  var credentialReady = false;
  var credentialPending = false;
  var requestId = ${JSON.stringify(write.nonce)};
  var resultCodes = ["jev_key_saved", "jev_key_removed", "jev_key_unchanged", "denied_mode", "denied_token", "denied_action", "denied_value", "failed"];
  var status = document.getElementById("jev-key-bridge-status");
  var credentialTimer;
  function credentialUnavailable() {
    credentialPending = false;
    credentialReady = false;
    if (status) status.textContent = "Key editing is unavailable. Enable Settings → Labs → Custom plugin UI, reconnect with write access, and reload this tab; or use OpenClaw Config. The field is unchanged.";
    Array.prototype.forEach.call(document.querySelectorAll('form[method="post"] button'), function (button) { button.disabled = false; });
  }
  if (status) {
    window.addEventListener("message", function (event) {
      var data = event.data;
      if (event.source !== window.parent || event.origin !== window.location.origin || !data || typeof data !== "object" || Array.isArray(data)) return;
      if (Object.keys(data).length !== 3 || data.type !== "plur1bus-jev-key-result" || data.requestId !== requestId || typeof data.code !== "string") return;
      if (data.code === "ready" && !credentialPending) {
        credentialReady = true;
        clearTimeout(credentialTimer);
        status.textContent = "Key editing is available. Saved keys are never displayed.";
      } else if (data.code === "unavailable") {
        clearTimeout(credentialTimer);
        credentialUnavailable();
      } else if (credentialPending && resultCodes.indexOf(data.code) !== -1) {
        clearTimeout(credentialTimer);
        credentialPending = false;
        window.location.replace(${JSON.stringify(CONTROL_UI_PATH)} + "?result=" + encodeURIComponent(data.code));
      }
    });
    credentialTimer = setTimeout(credentialUnavailable, 5000);
    window.parent.postMessage({ type: "plur1bus-jev-key-request", requestId: requestId, action: "probe" }, window.location.origin);
  }
  async function send(form) {
    if (form.querySelector('input[name="action"][value^="reminderDecision."]') && !form.reportValidity()) return;
    var query = new URLSearchParams(new FormData(form));
    query.set("via", "fetch");
    var credential = query.get("action") === "capture.jevKey.save" || query.get("action") === "capture.jevKey.remove";
    if (credential && (!credentialReady || credentialPending)) {
      if (!credentialPending) credentialUnavailable();
      return;
    }
    Array.prototype.forEach.call(form.querySelectorAll("button"), function (button) { button.disabled = true; });
    if (credential) {
      credentialPending = true;
      credentialTimer = setTimeout(credentialUnavailable, 10000);
      var request = { type: "plur1bus-jev-key-request", requestId: requestId, action: query.get("action") === "capture.jevKey.save" ? "save" : "remove", formToken: query.get("form_token") };
      if (request.action === "save") request.apiKey = query.get("api_key") || "";
      window.parent.postMessage(request, window.location.origin);
      return;
    }
    try {
      await fetch(form.getAttribute("action") + "?" + query.toString(), { method: "GET", mode: "no-cors", credentials: "include" });
      window.location.replace(${JSON.stringify(CONTROL_UI_PATH)});
    } catch {
      console.warn("PLUR1BUS dashboard request failed");
      Array.prototype.forEach.call(form.querySelectorAll("button"), function (button) { button.disabled = false; });
    }
  }
  var forms = document.querySelectorAll('form[method="post"]');
  Array.prototype.forEach.call(forms, function (form) {
    var range = form.querySelector('input[type="range"]');
    var output = form.querySelector('output');
    if (range && output) range.addEventListener("input", function () { output.value = range.value + " ms"; });
    Array.prototype.forEach.call(form.querySelectorAll('button[type="submit"]'), function (button) {
      button.addEventListener("click", function (event) {
        event.preventDefault();
        if (!button.disabled) send(form);
      });
    });
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      send(form);
    });
  });
})();</script>
`;
}

// connect-src for the fetch submit. The sandboxed frame has an opaque origin,
// so 'self' would match nothing; the page names the host it was served from,
// over either scheme, and nothing else. An unusable Host header yields no
// connect-src at all, which leaves the native form path as the only one.
function connectSourcesFor(request) {
  const host = request?.headers?.host;
  if (typeof host !== "string" || !/^[A-Za-z0-9.\-]+(?::\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](?::\d{1,5})?$/.test(host)) return "";
  return `http://${host} https://${host}`;
}

function queryOf(url) {
  const query = String(url || "").split("?")[1];
  return new URLSearchParams(query && query.length <= 4096 ? query : "");
}

function resultFromUrl(url) {
  const value = queryOf(url).get("result");
  return typeof value === "string" && /^[a-z_]{1,40}$/.test(value) ? value : "";
}

// ?agent=<id> only chooses which agent the LLM Tasks panel shows. Like ?edit=
// it writes nothing — but unlike ?edit= it also applies to a read-only page.
function viewFromUrl(url) {
  const value = queryOf(url).get("agent");
  return { agent: typeof value === "string" && VIEW_AGENT_RE.test(value) ? value : "" };
}

// ?edit=<agent>.<task> only changes which matrix cell shows a select; it never
// writes anything and is ignored on read-only pages.
function editFromUrl(url) {
  const value = queryOf(url).get("edit");
  return typeof value === "string" && EDIT_CELL_RE.test(value) ? value : "";
}

/**
 * Create the status page handler.
 *
 * Without a write surface this stays exactly what it was: GET and HEAD only.
 * With one, POST applies a single action and answers with a redirect, so a
 * reload never repeats it.
 */
export function createControlUiHttpHandler({ getProjection, now = Date.now, write = null } = {}) {
  if (typeof getProjection !== "function") throw new Error("PLUR1BUS control projection is required");
  if (typeof now !== "function") throw new Error("PLUR1BUS control clock is required");
  const mode = write?.mode === "reranker" || write?.mode === "all" ? write.mode : "off";
  const writable = mode !== "off";
  if (writable && (typeof write?.tokens?.issue !== "function" || typeof write?.applyAction !== "function")) {
    throw new Error("PLUR1BUS control write surface is incomplete");
  }

  // A fetch-submitted action cannot read the redirect (opaque response), so
  // its result waits here for the page's next load. One operator per tab;
  // the entry is shown once and expires quickly.
  let pendingResult = null;
  const PENDING_RESULT_TTL_MS = 90_000;
  const takePendingResult = () => {
    if (!pendingResult) return "";
    const { code, at } = pendingResult;
    pendingResult = null;
    return now() - at <= PENDING_RESULT_TTL_MS ? code : "";
  };

  const renderPage = async (request, response, result) => {
    const projection = await getProjection({ surface: "http" });
    // base64url: no "+" or "/" that would need escaping inside the attribute or the CSP.
    const nonce = writable ? randomBytes(18).toString("base64url") : "";
    const body = renderProjection(projection, now(), writable
      ? {
          mode,
          token: write.tokens.issue(),
          result: result || takePendingResult(),
          keyConfigured: write.rerankerKeyConfigured?.() === true,
          edit: editFromUrl(request?.url),
          compaction: typeof write.compactionStatus === "function" ? write.compactionStatus() : null,
          nonce,
        }
      : null, viewFromUrl(request?.url));
    response.statusCode = 200;
    setHeaders(response, "text/html; charset=utf-8", {
      allowForms: writable,
      nonce,
      connectSrc: writable ? connectSourcesFor(request) : "",
    });
    response.end(request.method === "HEAD" ? "" : body);
  };

  // One action: consume the token, apply, answer. A fetch-submitted action
  // gets 204 and its result is parked for the next page load; a native form
  // gets the redirect. The tab cookie is SameSite=None, so a valid single-use
  // token from a page this operator loaded is what separates a click from a
  // cross-site request, whichever method carried it.
  const applyForm = async (form, response) => {
    const code = write.tokens.consume(form.get(CONTROL_UI_FORM_TOKEN_FIELD))
      ? (await write.applyAction({ action: form.get(CONTROL_UI_ACTION_FIELD), form, mode })).code
      : "denied_token";
    if (form.get("via") === "fetch") {
      pendingResult = { code, at: now() };
      response.statusCode = 204;
      setHeaders(response, "text/plain; charset=utf-8", { allowForms: true });
      response.end("");
      return;
    }
    response.statusCode = 303;
    response.setHeader("location", `${CONTROL_UI_PATH}?result=${encodeURIComponent(code)}`);
    setHeaders(response, "text/plain; charset=utf-8", { allowForms: true });
    response.end("");
  };

  return async (request, response) => {
    const method = request?.method;
    if (method === "POST" && writable) {
      try {
        await applyForm(await readFormBody(request), response);
      } catch {
        response.statusCode = 400;
        setHeaders(response, "text/plain; charset=utf-8", { allowForms: true });
        response.end("Invalid PLUR1BUS control request");
      }
      return true;
    }
    if (method !== "GET" && method !== "HEAD") {
      response.statusCode = 405;
      response.setHeader("allow", writable ? "GET, HEAD, POST" : "GET, HEAD");
      setHeaders(response, "text/plain; charset=utf-8", { allowForms: writable });
      response.end("Method not allowed");
      return true;
    }
    // An action carried by GET: only from a writable page, only with the
    // token and an action name, only as the script sends it (via=fetch). The
    // host refuses a POST from the sandboxed frame, so this is the path the
    // buttons actually take inside the plugin tab.
    if (method === "GET" && writable) {
      const query = queryOf(request?.url);
      if (query.get(CONTROL_UI_ACTION_FIELD) === "capture.jevKey.save" || query.get(CONTROL_UI_ACTION_FIELD) === "capture.jevKey.remove") {
        response.statusCode = 405;
        response.setHeader("allow", "POST");
        setHeaders(response, "text/plain; charset=utf-8", { allowForms: true });
        response.end("Jev credential changes require POST");
        return true;
      }
      if (query.get("via") === "fetch" && query.get(CONTROL_UI_ACTION_FIELD) && query.get(CONTROL_UI_FORM_TOKEN_FIELD)) {
        try {
          await applyForm(query, response);
        } catch {
          response.statusCode = 400;
          setHeaders(response, "text/plain; charset=utf-8", { allowForms: true });
          response.end("Invalid PLUR1BUS control request");
        }
        return true;
      }
    }
    try {
      await renderPage(request, response, resultFromUrl(request?.url));
    } catch {
      response.statusCode = 503;
      setHeaders(response, "text/plain; charset=utf-8", { allowForms: writable });
      response.end(request.method === "HEAD" ? "" : "PLUR1BUS status is temporarily unavailable");
    }
    return true;
  };
}

function validateStatusParams(params) {
  if (params === undefined) return;
  if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).length !== 0) {
    throw new Error("invalid PLUR1BUS control status request");
  }
}

/**
 * Register dashboard read surfaces and the opt-in, token-bound Jev key writer.
 * @param {object} options OpenClaw API, projection reader, and optional write surface.
 * @returns {object} Registered tab and write-mode status.
 */
export function registerControlUiRuntime({ api, getProjection, write = null } = {}) {
  if (typeof api?.registerGatewayMethod !== "function") {
    throw new Error("OpenClaw registerGatewayMethod capability unavailable for PLUR1BUS control status");
  }
  if (typeof getProjection !== "function") throw new Error("PLUR1BUS control projection is required");
  const mode = write?.mode === "reranker" || write?.mode === "all" ? write.mode : "off";

  if (mode === "all") {
    api.registerGatewayMethod(CONTROL_UI_JEV_KEY_METHOD, async ({ params, respond }) => {
      const keys = params?.action === "save" ? ["action", "formToken", "apiKey"]
        : params?.action === "remove" ? ["action", "formToken"] : null;
      if (!keys || !params || typeof params !== "object" || Array.isArray(params)
        || Object.keys(params).length !== keys.length || Object.keys(params).some((key) => !keys.includes(key))
        || typeof params.formToken !== "string" || (params.action === "save" && typeof params.apiKey !== "string")) {
        respond(true, { code: "denied_value" });
        return;
      }
      if (!write.tokens.consume(params.formToken)) {
        respond(true, { code: "denied_token" });
        return;
      }
      try {
        const action = params.action === "save" ? "capture.jevKey.save" : "capture.jevKey.remove";
        const form = new URLSearchParams(params.action === "save" ? { api_key: params.apiKey } : {});
        const result = await write.applyAction({ action, form, mode });
        respond(true, { code: result.code });
      } catch {
        respond(true, { code: "failed" });
      }
    }, { scope: "operator.write" });
  }

  api.registerGatewayMethod(
    CONTROL_UI_GATEWAY_METHOD,
    async ({ params, respond }) => {
      try {
        validateStatusParams(params);
        respond(true, { status: await getProjection({ surface: "gateway" }) });
      } catch {
        respond(false, undefined, {
          code: "plur1bus_control_status_unavailable",
          message: "PLUR1BUS control status is unavailable",
        });
      }
    },
    { scope: "operator.read" },
  );

  // OpenClaw exposes this both flat on the api object and, since the facade
  // rework, under session.controls. Reading only the nested path silently
  // registered no tab on 2026.8.2 — the HTTP route answered, but the Control UI
  // reported "Plugin panel unavailable" because no descriptor ever arrived.
  const registerDescriptor = typeof api.registerControlUiDescriptor === "function"
    ? api.registerControlUiDescriptor.bind(api)
    : api.session?.controls?.registerControlUiDescriptor;
  if (typeof api.registerHttpRoute !== "function" || typeof registerDescriptor !== "function") {
    api.logger?.warn?.("memory-lancedb-namespaced: OpenClaw Control UI tab capability unavailable; Gateway status remains active");
    return { tabRegistered: false };
  }

  api.registerHttpRoute({
    path: CONTROL_UI_PATH,
    auth: "gateway",
    match: "exact",
    handler: createControlUiHttpHandler({ getProjection, write }),
  });
  // The host mints the frame's grant from these scopes and only mounts the tab
  // for an operator who holds them. Asking for write authority while the tab
  // cannot use it would hide the dashboard from read-only operators for
  // nothing, so the scope follows the configured mode.
  registerDescriptor({
    surface: "tab",
    id: "plur1bus",
    label: "PLUR1BUS",
    description: mode === "off"
      ? "Workspace memory, providers, and migration status"
      : "Workspace memory, providers, migration status, and provider switching",
    path: CONTROL_UI_PATH,
    icon: "database",
    group: "control",
    requiredScopes: mode === "off" ? ["operator.read"] : ["operator.read", "operator.write"],
  });
  return { tabRegistered: true, writeMode: mode };
}
