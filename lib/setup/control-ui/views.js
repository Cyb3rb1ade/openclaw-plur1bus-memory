/**
 * Modular 2026 Operator Workspace SSR renderers for the PLUR1BUS Control UI.
 * Pure HTML string renderers: zero `api.` references, zero raw innerHTML/scripts,
 * zero leaked `title="..."` attributes on minimal renders.
 */

import {
  CAPTURE_CHUNKING_CHOICES,
  EMBEDDING_PREPARATION_CATALOG,
  RERANKER_CHOICES,
  isRefusalCode,
  writeResultText,
} from "../control-ui-write.js";
import { decisionReasonLabel, egressNotice, hasEgressBlockedUse } from "../../decision/describe.js";
import { isPartitionId } from "../control-ui-compaction.js";
import { instanceProcessLabel, instanceStateLabel } from "../../local-inference/view.js";
import { renderIcon } from "./icons.js";
import { renderDashboardStyles } from "./theme.js";
import { describeHostSkillWorkshopState, skillCuratorNoticeText } from "../skill-default.js";
import {
  renderSsrCapacityGaugesSvg,
  renderSsrFeatureDonutSvg,
  renderSsrPartitionChartSvg,
  renderSsrPipelineSvg,
  renderSsrSupersessionChartSvg,
} from "./charts.js";
import {
  ACTIVE_MODEL_PREPARATION_STATES,
  CONTROL_UI_PATH,
  MATRIX_MAX_COLUMNS,
  RECOMMENDED_EMBEDDING_MODEL,
  activeReembeddingRefreshSeconds,
  asArray,
  asObject,
  buildFallbackEmbeddingCatalog,
  dashboardRefreshSeconds,
  describeObservedAge,
  escapeHtml,
  formStart,
  formatBytes,
  formatBytesPlain,
  pendingContext,
  pendingMark,
  renderAge,
  renderBadge,
  renderHelpTip,
  renderModelOptions,
  safeFinite,
  safeInteger,
  safeText,
  stateName,
  writeContext,
} from "./format.js";

const HEALTH_REASONS = Object.freeze({
  "lancedb:partition_count_failed": "A partition could not be counted — usually a cold or busy LanceDB right after a plugin reload. The card counts below may be incomplete.",
  "lancedb:gc_count_failed": "The cards that count toward the garbage-collection cap could not be counted for a store. Its headroom is unknown, and the cap cannot be changed until the next successful scan.",
  "lancedb:partition_list_failed": "A partition directory could not be listed. Stores that were not read are missing from the counts.",
  "storage:storage_measure_failed": "The size measurement did not finish, so Storage is a lower bound.",
  "health:partition_id_unsupported": "A partition name does not match the supported id format and was skipped.",
  "health:partition_limit_reached": "The scan stopped at its partition limit; agents beyond it are not counted.",
  "health:health_scan_failed": "The health scan itself failed. The numbers below are from the last successful run, or missing.",
  "health:health_unavailable": "No health snapshot has been taken yet — right after a gateway start the first scan is still running.",
});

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

const OPTIONAL_CREDENTIAL_UI_DEFINITIONS = Object.freeze([
  ["remindersJev", "Reminders (Jev)", "reminders.jev.apiKey", "Classifies reminder intent via Jev/TypeSafe when hosted reminder detection is active."],
  ["captureChunkingJev", "Capture Chunking (Jev)", "captureChunkingJev.apiKey", "Splits long captured turns via Jev/TypeSafe when Automatic storage mode is active."],
]);

const CREDENTIAL_STATUS_HELP = Object.freeze({
  configured: "A value or reference is present. PLUR1BUS never reads it here, so this says nothing about whether the key is still valid.",
  host_route: "No key of its own, and none needed: this capability runs on OpenClaw's configured model route. Nothing is missing here.",
  missing: "Nothing is configured at this path, no default environment variable that the runtime would read is set, and there is no host route to fall back on. The feature that needs it stays off.",
  not_required: "This provider needs no key: a local model, or the capability is switched off.",
  optional: "Not switched on. This capability is optional, so nothing is missing.",
  invalid: "Something is configured but it is neither a string nor a recognised SecretRef. Fix the shape, otherwise the feature stays off.",
});

const CREDENTIAL_SOURCE_HELP = Object.freeze({
  plaintext: "The key sits directly in the config file. Works, but a SecretRef keeps it out of backups and diffs.",
  env: "Resolved from the environment variable named in apiKeyEnv at runtime.",
  env_default: "No config path is set; the runtime falls back to its default environment variable, and that variable is present.",
  env_unused: "The provider's usual environment variable is set, but the config does not name it, so the feature stays off. Name it in the apiKeyEnv path shown, or pick the provider again on this dashboard.",
  store: "Resolved from the OpenClaw secret store.",
  file: "Read from a file on disk.",
  exec: "Produced by an external command at runtime.",
});

const SKILL_STATUS_LABEL = Object.freeze({
  pending_review: "pending",
  activation_partial: "partially applied",
  active: "active",
});

const FEATURE_CATEGORIES = Object.freeze([
  ["all", "All"],
  ["core", "Core"],
  ["recall", "Recall"],
  ["emotion", "Emotion"],
  ["consolidation", "Consolidation"],
  ["obsidian", "Obsidian"],
  ["runtime", "Runtime"],
]);

const DECISION_ERRORS = Object.freeze({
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
});

const WORKSPACE_TABS = Object.freeze([
  ["overview", "Overview", "activity"],
  ["features", "Features", "sliders"],
  ["models", "Models", "cpu"],
  ["skills", "Skills & Reminders", "sparkles"],
  ["embeddings", "Embeddings", "layers"],
  ["security", "Workspaces & Security", "shield"],
  ["all", "All", "database"],
]);

const JUMP_TARGETS = Object.freeze([
  ["overview-visuals-title", "Pipeline", "overview"],
  ["memory-health-title", "Health", "overview"],
  ["operations-title", "Capacity", "overview"],
  ["workspace-matrix-title", "Workspaces", "security"],
  ["feature-controls-title", "Features", "features"],
  ["chat-models-title", "Chat", "models"],
  ["compaction-models-title", "Compaction", "models"],
  ["experience-title", "Experience", "models"],
  ["temperament-title", "Temperament", "models"],
  ["llm-tasks-title", "LLM Tasks", "models"],
  ["subagent-models-title", "Subagents", "models"],
  ["skill-workshop-title", "Skills", "skills"],
  ["reminder-decision-title", "Reminders", "skills"],
  ["obsidian-title", "Obsidian", "security"],
  ["credentials-title", "Credentials", "security"],
  ["embedding-dimension-planner-title", "Dimensions", "embeddings"],
  ["model-preparation-title", "Preparation", "embeddings"],
  ["reembedding-workflow-title", "Re-Embedding", "embeddings"],
]);

function inferFeatureCategory(entry) {
  if (typeof entry.category === "string" && entry.category) return entry.category;
  const id = String(entry.id || "");
  if (["capture", "embedding", "reminders"].includes(id)) return "core";
  if (["recall", "reranker", "query-refinement", "semantic-lens", "decision-trace", "semantic-compression", "cross-agent-recall"].includes(id)) return "recall";
  if (["emotion", "style-directive", "continuity"].includes(id)) return "emotion";
  if (["merging", "knowledge-promotion", "dreaming", "skill-miner", "gc", "critical-push", "nightly-compaction", "retroactive-interference"].includes(id)) return "consolidation";
  if (["obsidian-bridge", "morning-review", "evening-review"].includes(id)) return "obsidian";
  return "runtime";
}

function renderKpiStrip(status, pending, nowMs) {
  const health = asObject(status.memoryHealth);
  const healthState = stateName(health.status);
  const healthDot = healthState === "ready" ? "is-ok" : healthState === "degraded" ? "is-warn" : healthState === "failed" ? "is-danger" : "";
  const observedAt = safeInteger(health.observedAt);
  const healthSub = observedAt ? `Observed ${describeObservedAge(observedAt, nowMs)}` : "No snapshot yet";

  const byAgent = asArray(asObject(health.cards).byAgent).filter((e) => asObject(e) && safeInteger(e.cards) !== null);
  const totalCards = byAgent.reduce((sum, entry) => sum + entry.cards, 0);
  const storagePlain = formatBytesPlain(health.storage?.bytes);
  const cardsValue = byAgent.length > 0 ? totalCards.toLocaleString("en-US") : "—";
  const cardsSub = byAgent.length > 0
    ? `${byAgent.length} partition${byAgent.length === 1 ? "" : "s"} · ${storagePlain}`
    : storagePlain !== "—" ? `Storage ${storagePlain}` : "No partitions observed";

  const featureCards = asArray(status.featureCards).filter((entry) => asObject(entry));
  const fCounts = { on: 0, blocked: 0, off: 0 };
  for (const card of featureCards) {
    if (card.effective === true) fCounts.on += 1;
    else if (card.configured === true) fCounts.blocked += 1;
    else fCounts.off += 1;
  }
  const featureDot = fCounts.blocked > 0 ? "is-warn" : fCounts.on > 0 ? "is-ok" : "";
  const featureVal = featureCards.length > 0 ? `${fCounts.on} / ${featureCards.length}` : "—";
  const featureSub = featureCards.length > 0 ? `${fCounts.blocked} blocked · ${fCounts.off} off` : "No features reported";

  // "missing" means the page looked in the wrong place or the file is gone: "in sync" would be a guess.
  const fileProblem = pending.status === "unreadable" ? "Unreadable" : pending.status === "missing" ? "Not found" : "";
  const pendingDot = fileProblem || pending.stale ? "is-danger" : pending.count > 0 ? "is-warn" : "is-ok";
  const pendingVal = fileProblem || (pending.count > 0 ? `${pending.count} pending` : "In sync");
  const pendingSub = fileProblem
    ? `Config file ${fileProblem.toLowerCase()}`
    : pending.count > 0
      ? (pending.stale ? "Reload likely failed" : "Waiting for reload")
      : "Running matches saved";

  const providers = asObject(status.providers);
  const embedding = asObject(providers.embedding);
  const reranker = asObject(providers.reranker);
  const dims = safeInteger(embedding.dimensions);
  const vectorVal = dims ? `${dims}d` : (embedding.provider ? String(embedding.provider) : "—");
  const vectorSub = reranker.provider ? `Reranker: ${reranker.provider}` : "Reranker: off";

  const watch = asObject(status.healthWatch);
  const llmFailures = asArray(asObject(watch.llm).failures).reduce((sum, row) => sum + safeInteger(asObject(row).count, 0), 0);
  const gwAlerts = asArray(asObject(watch.gateway).signals).filter((row) => ["degraded", "failed", "attention"].includes(stateName(asObject(row).state))).length;
  const gwUnknown = asObject(watch.gateway).attempted === true && watch.gateway.readable !== true;
  const watchDot = gwAlerts > 0 ? "is-danger" : llmFailures > 0 || gwUnknown ? "is-warn" : "is-ok";
  const watchVal = gwUnknown ? `${llmFailures} LLM · ? GW` : llmFailures + gwAlerts > 0 ? `${llmFailures} LLM · ${gwAlerts} GW` : "Clear";
  const watchSub = gwUnknown ? "Gateway log unreadable" : "Last 24 hours";

  const card = (label, value, sub, dot, tipBody, tipEffect) => `<div class="kpi-card"><span class="kpi-label"><span class="kpi-label-left"><span>${escapeHtml(label)}</span>${renderHelpTip(label, tipBody, tipEffect)}</span><span class="kpi-dot ${dot}" aria-hidden="true"></span></span><strong class="kpi-value">${escapeHtml(value)}</strong><span class="kpi-sub">${escapeHtml(sub)}</span></div>`;
  return `<section class="kpi-strip" aria-label="Status overview">`
    + card("Memory Health", healthState === "unknown" ? "—" : healthState.replaceAll("_", " "), healthSub, healthDot, "Aggregate status of the background LanceDB store scan across all agent partitions.", "Read-only — refreshes asynchronously without blocking page load.")
    + card("Cards & Storage", cardsValue, cardsSub, byAgent.length > 0 ? "is-info" : "", "Total stored memory cards across private agent partitions, including archived, superseded and deleted ones, and measured LanceDB disk usage.", "Use Compact in Memory Health to reclaim fragments in background.")
    + card("Features", featureVal, featureSub, featureDot, "Active PLUR1BUS capabilities compared to total cards. Blocked features are enabled in config but missing a runtime dependency.", "Toggle features under Feature Controls (~1 min plugin reload).")
    + card("Config Sync", pendingVal, pendingSub, pendingDot, "Tracks differences between saved openclaw.json values and the currently running plugin instance.", "Changes apply automatically after ~1 min reload.")
    + card("Vector Space", vectorVal, vectorSub, dims ? "is-info" : "", "Active embedding vector dimensions and active recall reranker provider.", "Change reranker in Memory Health or migrate embeddings under Embeddings.")
    + card("24h Watch", watchVal, watchSub, watchDot, "Background LLM call failures and OpenClaw gateway log warnings observed in the last 24 hours.", "Read-only diagnostic counters.")
    + `</section>`;
}

function renderPendingNotice(pending, nowMs) {
  if (pending.status === "unreadable") {
    return `<div class="notice notice-pending">${renderBadge("attention")} The config file could not be read, so this page cannot tell whether a saved change is already running.</div>`;
  }
  if (pending.status === "missing") {
    return `<div class="notice notice-pending">${renderBadge("attention")} No openclaw.json was found where the Gateway environment points, so this page cannot tell whether a saved change is already running.</div>`;
  }
  if (!pending.count) return "";
  const age = pending.savedAt ? describeObservedAge(pending.savedAt, nowMs) : "just now";
  const what = `${pending.count} saved change${pending.count === 1 ? "" : "s"}`;
  return `<div class="notice notice-pending">${renderBadge(pending.stale ? "attention" : "current")} <strong>${escapeHtml(what)} not yet running.</strong> ${renderHelpTip("Pending Reload", "Saved changes are written safely to openclaw.json first; OpenClaw reloads the plugin runtime shortly afterward so running values catch up.", "No action needed unless stale (>3 min), in which case restart the gateway.")} `
    + (pending.stale
      ? `Saved ${escapeHtml(age)}; a plugin reload normally lands within a minute, so this one probably failed — restart the gateway to apply it. `
      : `Saved ${escapeHtml(age)}; the plugin reload takes about a minute. `)
    + `Until then every value below is the one actually running, and the changed ones are marked <span class="pending-mark">pending</span>.</div>`;
}

function renderResultBanner(write) {
  const text = writeResultText(write.result);
  if (!text) return "";
  const ok = write.refused || isRefusalCode(write.result) ? "attention" : "complete";
  return `<div class="notice notice-result" role="status" data-result-banner="${escapeHtml(ok)}">${renderBadge(ok)} <span data-result-text>${escapeHtml(text)}</span></div>`;
}

function activeRerankerChoiceFromProviders(providers) {
  const reranker = asObject(asObject(providers).reranker);
  if (!reranker.provider || reranker.provider === "disabled") return "disabled";
  const match = RERANKER_CHOICES.find((choice) => (
    choice.provider === reranker.provider
    && (choice.model === null || choice.model === reranker.model)
  ));
  return match ? match.id : null;
}

function isRerankerChoiceKeyConfigured(choice, write) {
  if (!choice.needsKey) return true;
  if (write.rerankerKeys && Object.hasOwn(write.rerankerKeys, choice.provider)) {
    return write.rerankerKeys[choice.provider] === true;
  }
  return choice.provider === "cohere" && write.keyConfigured === true;
}

// The HTTP page is served behind gateway auth only, so it has no operator.admin
// scope and never offers admin-tier controls (re-embedding steps, guarded
// switches, a custom reranker endpoint). The hint says where they live.
const ADMIN_ONLY_HINT = "Needs operator.admin: use the native PLUR1BUS Control UI with an admin session, or the CLI. "
  + "To grant it: on the gateway host run `openclaw devices list`, then `openclaw devices approve <requestId>` (or `--latest`) and reload. / "
  + "Braucht operator.admin: in der nativen PLUR1BUS-Oberfläche mit Admin-Sitzung oder per CLI ändern. "
  + "Freigeben: auf dem Gateway-Rechner `openclaw devices list`, dann `openclaw devices approve <Anfrage-ID>` (oder `--latest`) ausführen und neu laden.";

function adminOnlyHint() {
  return `<span class="hint admin-only">${escapeHtml(ADMIN_ONLY_HINT)}</span>`;
}

const UNCLEAR_KEY_HINT = `<span class="hint">The configuration does not say which provider the stored key belongs to. Set reranker.provider in openclaw.json once to that provider (for example cohere) and switch here afterwards. / Aus der Konfiguration geht nicht hervor, zu welchem Provider der gespeicherte Schlüssel gehört. Setze reranker.provider in openclaw.json einmal auf diesen Provider (zum Beispiel cohere) und schalte danach hier um.</span>`;

function renderRerankerSwitch(write, providers) {
  if (!write.reranker) return "";
  const storedKey = write.rerankerKeys?.storedKey;
  const active = activeRerankerChoiceFromProviders(providers);
  const options = RERANKER_CHOICES.map((choice) => {
    const current = choice.id === active;
    const blocked = choice.needsKey && !isRerankerChoiceKeyConfigured(choice, write);
    const label = `<div><span class="switch-label">${escapeHtml(choice.label)}</span><span class="switch-detail">${escapeHtml(choice.detail)}</span></div>`;
    if (current) return `<li class="switch-option is-current">${label}${renderBadge("current")}</li>`;
    if (blocked) {
      return `<li class="switch-option">${label}${storedKey === "unclear" ? UNCLEAR_KEY_HINT : '<span class="hint">Needs a key first</span>'}</li>`;
    }
    if (choice.provider === "remote") {
      return `<li class="switch-option">${label}${adminOnlyHint()}</li>`;
    }
    // Off and the local models keep the stored key; another hosted provider would delete it.
    const unclear = storedKey === "unclear";
    const replace = choice.needsKey && storedKey && storedKey !== choice.provider
      ? `${unclear ? UNCLEAR_KEY_HINT : ""}<label class="hint"><input type="checkbox" name="replace_key" value="yes"> Delete the stored key${unclear ? "" : ` of ${escapeHtml(storedKey)}`} / Den gespeicherten Schlüssel${unclear ? "" : ` von ${escapeHtml(storedKey)}`} löschen</label>`
      : "";
    return `<li class="switch-option">${label}`
      + `${formStart(write, "reranker.set")}`
      + `<input type="hidden" name="choice" value="${escapeHtml(choice.id)}">${replace}`
      + `<button type="submit">Switch</button></form></li>`;
  }).join("");
  return `<ul class="switch-list">${options}</ul>`;
}

function renderCountList(values, emptyMessage, { zeroHint = "", allowUnknown = false } = {}) {
  const valid = asArray(values).filter((entry) => asObject(entry) && (
    safeInteger(entry?.cards) !== null || (allowUnknown && entry?.cards === null)
  ));
  const entries = valid.map((entry) => `<li><code>${safeText(entry.id)}</code><strong>${entry.cards === null ? "Unavailable" : safeInteger(entry.cards)}</strong></li>`);
  if (entries.length === 0) return `<p class="empty">${escapeHtml(emptyMessage)}</p>`;
  const allZero = zeroHint && valid.every((entry) => safeInteger(entry.cards) === 0);
  return `<ul class="count-list">${entries.join("")}</ul>${allZero ? `<p class="hint">${escapeHtml(zeroHint)}</p>` : ""}`;
}

function renderCompactionControl(id, write) {
  if (!isPartitionId(id)) return "";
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
  return `${formStart(write, "compaction.start", { className: "row-form" })}`
    + `<input type="hidden" name="partition" value="${escapeHtml(id)}">`
    + `${button}</form>${note}`;
}

function renderPartitionList(values, emptyMessage, write = writeContext(null)) {
  const valid = asArray(values)
    .filter((entry) => asObject(entry) && safeInteger(entry?.cards) !== null && typeof entry?.id === "string");
  if (valid.length === 0) return `<p class="empty">${escapeHtml(emptyMessage)}</p>`;
  const toolbar = write.mode !== "off" && valid.length > 1
    ? `<div class="partition-toolbar">`
      + `<input type="search" data-partition-search placeholder="Filter partitions…" aria-label="Filter agent partitions">`
      + `<button type="button" class="chip" data-partition-hide-zero aria-pressed="false">Hide 0-card</button>`
      + `<button type="button" class="chip" data-partition-sort="cards-desc">Sort: Cards ↓</button>`
      + `<span class="hint" data-partition-count>${valid.length} total</span></div>`
    : "";
  const rows = valid.map((entry) => {
    const cards = safeInteger(entry.cards);
    const control = write.compaction ? renderCompactionControl(entry.id, write) : "";
    const tail = write.compaction
      ? `<span class="row-tail"><strong>${cards}</strong>${control}</span>`
      : `<strong>${cards}</strong>`;
    return `<li data-partition-row data-partition-id="${escapeHtml(entry.id.toLowerCase())}" data-partition-cards="${cards}"><code>${safeText(entry.id)}</code>${tail}</li>`;
  }).join("");
  return `${toolbar}<div class="partition-scroll"><ul class="count-list">${rows}</ul></div>`;
}

function renderRerankerCard(providers, features, write = writeContext(null), pending = null) {
  const reranker = asObject(providers).reranker;
  const state = asObject(asObject(features).reranker);
  const localJina = RERANKER_CHOICES.find((c) => c.id === "local-jina")?.model || "jinaai/jina-reranker-v2-base-multilingual";
  const localBge = RERANKER_CHOICES.find((c) => c.id === "local-bge")?.model || "woxpas-ai/bge-reranker-v2-m3-onnx";
  const mark = pending ? pendingMark(pending, "reranker") : "";
  // Read-only guidance must reference schema-accepted provider values and NEVER wrap "jina" in <code>.
  const guidance = `<p><code>reranker.provider</code> takes <code>local-transformers</code>, <code>cohere</code> or <code>disabled</code> (plus hosted JinaAI, Voyage or <code>remote</code> endpoints). For a local reranker, <code>reranker.local.model</code> picks the model: <code>${escapeHtml(localJina)}</code> for JinaAI or <code>${escapeHtml(localBge)}</code> for BGE. Both run locally and need no key. <code>cohere</code> reads its key from <code>reranker.apiKey</code> or <code>reranker.apiKeyEnv</code>.</p>`;
  const cardClass = write.reranker ? "card card-wide" : "card";
  const rerankTip = renderHelpTip("Reranking", "Re-orders recalled memory candidates by semantic relevance before prompt injection. Local models need no API key; hosted endpoints require a configured key.", "Switching saves to openclaw.json and triggers ~1 min plugin reload.");
  if (!reranker) {
    return `<article class="${cardClass}"><div class="title-with-tip"><h3>Reranking${mark}</h3>${rerankTip}</div><p>No reranker is active. Recall returns candidates in raw similarity order.</p>
${guidance}${renderRerankerSwitch(write, providers)}</article>`;
  }
  const provider = asObject(reranker);
  const blocked = state.configured === true && state.effective === false;
  const note = blocked
    ? `<p>Switched on but held back: <code>${safeText(state.reason)}</code>. Recall falls back to raw similarity order until the runtime is available.</p>`
    : "";
  return `<article class="${cardClass}"><div class="title-with-tip"><h3>Reranking${mark}</h3>${rerankTip}</div><dl><dt>Provider</dt><dd>${safeText(provider.provider)}</dd><dt>Model</dt><dd>${safeText(provider.model)}</dd>${
    provider.revision ? `<dt>Revision</dt><dd><code>${safeText(provider.revision)}</code></dd>` : ""
  }</dl>${note}
${write.reranker ? "" : guidance}${renderRerankerSwitch(write, providers)}</article>`;
}

function healthExplanation(health, nowMs) {
  const lastError = asObject(health.lastError);
  const parts = [];
  if (lastError.component && lastError.code) {
    const key = `${lastError.component}:${lastError.code}`;
    parts.push(HEALTH_REASONS[key] || `The scan reported ${escapeHtml(key)}.`);
    const observedAt = safeInteger(health.observedAt);
    if (observedAt) parts.push(`Observed ${escapeHtml(describeObservedAge(observedAt, nowMs))}; the next scan runs within the minute.`);
  }
  if (health.storage?.complete === false && safeInteger(health.storage?.bytes) !== null) {
    parts.push("The size scan was incomplete, so <strong>Storage</strong> is a lower bound, not the full figure.");
  }
  return parts.length ? `<p class="health-reason">${parts.join(" ")}</p>` : "";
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
  const unreadable = gateway.attempted === true && gateway.readable !== true
    ? `<p class="health-reason">The gateway log could not be read here (set <code>healthWatch.gatewayLogDir</code> if OpenClaw logs somewhere else), so these signals are unknown.</p>`
    : "";
  return `<div class="grid grid-2">
<article class="card"><div class="section-heading"><h3 id="health-watch-llm-title">LLM failures (24 h)</h3>${renderBadge(llm.state)}</div><p>Background LLM calls this plugin made inside the gateway process (not separate feature-cron processes) that failed since the gateway started, at most the last 24 hours. Degraded when one feature fails the same way three times — timeouts under load excepted.</p>
<div class="table-wrap"><table><thead><tr><th scope="col">Feature</th><th scope="col">Agent</th><th scope="col">Cause</th><th scope="col">Count</th><th scope="col">Last</th></tr></thead><tbody>${failures || '<tr><td colspan="5">No failed LLM calls recorded.</td></tr>'}</tbody></table></div></article>
<article class="card"><div class="section-heading"><h3 id="health-watch-gateway-title">Gateway signals (24 h)</h3>${renderBadge(gateway.state)}</div><p>Counted from the OpenClaw gateway log (tail of today and yesterday, refreshed at most once a minute). An agent database cleanup failure within 15 minutes means every agent is failing until the gateway restarts.</p>${unreadable}
<div class="table-wrap"><table><thead><tr><th scope="col">Signal</th><th scope="col">Count</th><th scope="col">Last</th><th scope="col">State</th></tr></thead><tbody>${signals || '<tr><td colspan="4">No gateway signals available.</td></tr>'}</tbody></table></div></article>
</div>`;
}

function renderMemoryHealth(value, providers, features, nowMs = Date.now(), write = writeContext(null), healthWatch = null, pending = null) {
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
  return `<section class="panel" aria-labelledby="memory-health-title" data-tab="overview">
<div class="section-heading"><div><h2 id="memory-health-title">Memory Health</h2><p>Aggregate-only LanceDB status; no memory card content is shown. Snapshot observed ${observed}; it is refreshed in the background, so this page never waits for a scan.</p>${healthExplanation(health, nowMs)}</div>${renderBadge(health.status)}</div>
<div class="grid grid-2">
<article class="card"><h3>Embedding space</h3><dl><dt>Provider</dt><dd>${safeText(embedding.provider)}</dd><dt>Model</dt><dd>${safeText(embedding.model)}</dd><dt>Fingerprint</dt><dd><code>${safeText(embedding.fingerprint)}</code></dd><dt>Dimensions</dt><dd>${safeText(embedding.dimensions)}</dd></dl></article>
<article class="card"><h3>LanceDB</h3><dl><dt>Storage</dt><dd>${formatBytes(health.storage?.bytes)}</dd><dt>Scan complete</dt><dd>${health.storage?.complete === true ? "yes" : "no"}</dd><dt>Last health error</dt><dd>${error}</dd></dl></article>
</div>
<div class="grid grid-2">
<article class="card"><div class="title-with-tip"><h3>Cards by agent</h3>${renderHelpTip("Agent Partitions & Compaction", "Private LanceDB memory stores per agent. Compact merges small LanceDB fragments to keep recall fast without deleting memories.", "Compaction runs asynchronously in background; one partition at a time.")}</div>${renderPartitionList(cards.byAgent, "No private agent cards observed.", write)}</article>
<div class="grid" style="margin-top:0">
<article class="card"><h3>Cards by workspace</h3>${renderCountList(cards.byWorkspace, "No shared workspace cards observed.", { zeroHint: "These shared workspace partitions exist but hold no cards yet. A card gets there through /share <id>; recall still runs on each agent's private partition." })}</article>
<article class="card"><h3>Cards by primary agent</h3>${renderCountList(cards.byPrimaryAgent, "No channel-bound agent found.", { allowUnknown: true })}</article>
</div>
</div>
<div class="grid">${renderRerankerCard(providers, features, write, pending)}</div>
${renderHealthWatch(healthWatch, nowMs)}
<h3 style="margin-top:14px">Namespaces</h3><div class="table-wrap"><table><thead><tr><th scope="col">Namespace</th><th scope="col">Dimensions</th><th scope="col">Cards</th></tr></thead><tbody>${namespaces || '<tr><td colspan="3">No namespace health data available.</td></tr>'}</tbody></table></div>
</section>`;
}

function renderOperations(value, nowMs = Date.now()) {
  const ops = asObject(value);
  const gc = asObject(ops.gc);
  const cap = safeInteger(gc.maxMemoryCount);
  const minStrength = safeFinite(gc.minMemoryStrength);
  const maxDbSizeMb = safeFinite(gc.maxDbSizeMb);
  const last = asObject(gc.lastRun);
  const lastAt = safeInteger(last.at);
  const agentRows = asArray(gc.agents).filter((row) => asObject(row) && typeof row.id === "string").map((row) => {
    const pct = safeInteger(row.usedPct);
    const tone = pct === null ? "" : pct >= 90 ? " is-critical" : pct >= 70 ? " is-warning" : "";
    const dbSize = safeFinite(row.dbSizeMb);
    return `<tr><th scope="row"><code>${safeText(row.id)}</code></th><td>${safeInteger(row.cards) === null ? "—" : safeInteger(row.cards).toLocaleString("en-US")}</td>`
      + `<td>${cap ? `${cap.toLocaleString("en-US")}` : "—"}</td>`
      + `<td>${pct === null ? "—" : `<span class="headroom${tone}"><progress value="${Math.min(pct, 100)}" max="100" aria-label="${escapeHtml(`${row.id}: ${pct} % of the cap`)}"></progress> ${pct} %</span>`}</td>`
      + `<td>${dbSize === null ? "—" : `${dbSize.toLocaleString("en-US", { maximumFractionDigits: 1 })} MB`}</td>`
      + `<td>${safeInteger(row.activeAtGc) === null ? "—" : safeInteger(row.activeAtGc).toLocaleString("en-US")}</td>`
      + `<td>${safeInteger(row.archivedLastRun) === null ? "—" : safeInteger(row.archivedLastRun).toLocaleString("en-US")}</td></tr>`;
  }).join("");
  const gcSummary = lastAt
    ? `Last run <time datetime="${escapeHtml(new Date(lastAt).toISOString())}">${escapeHtml(describeObservedAge(lastAt, nowMs))}</time>: ${safeInteger(last.totalArchived, 0).toLocaleString("en-US")} archived, ${safeInteger(last.totalSkipped, 0).toLocaleString("en-US")} skipped across ${safeInteger(last.agentsChecked, 0)} agents (${safeInteger(last.runs, 0)} runs on record).`
    : "No gc report found yet; the job writes one after its first run.";
  const gcMetaParts = [];
  if (minStrength !== null) gcMetaParts.push(`<span><code>gc.minMemoryStrength</code>: <strong>${escapeHtml(String(minStrength))}</strong></span>`);
  if (maxDbSizeMb !== null) gcMetaParts.push(`<span><code>gc.maxDbSizeMb</code>: <strong>${escapeHtml(maxDbSizeMb.toLocaleString("en-US"))} MB</strong></span>`);
  const gcMeta = gcMetaParts.length ? `<div class="gc-meta">${gcMetaParts.join("")}</div>` : "";

  const pressure = asObject(ops.pressure);
  const level = typeof pressure.level === "string" ? pressure.level : "unknown";
  const pressureCard = ops.pressure
    ? `<article class="card"><div class="card-heading"><h3>Process pressure</h3>${renderBadge(level === "ok" ? "ready" : level === "warning" ? "degraded" : level === "critical" ? "failed" : "unavailable")}</div>
<dl><dt>RSS</dt><dd>${formatBytes(pressure.rssBytes)}</dd><dt>Heap used</dt><dd>${formatBytes(pressure.heapUsedBytes)}</dd><dt>Warning at</dt><dd>${formatBytes(pressure.warningBytes)}</dd><dt>Critical at</dt><dd>${formatBytes(pressure.criticalBytes)}</dd><dt>Gate</dt><dd>${pressure.gateEnabled === false ? "off — background work is never shed" : "on — low-priority work is shed above warning"}</dd></dl></article>`
    : `<article class="card"><h3>Process pressure</h3><p class="empty">No pressure reading available.</p></article>`;
  const runtimeRows = asArray(ops.runtime).filter((row) => asObject(row) && typeof row.key === "string").map((row) => {
    const val = row.value === null || row.value === undefined ? "—"
      : typeof row.value === "boolean" ? (row.value ? "on" : "off")
        : typeof row.value === "number" ? `${row.value.toLocaleString("en-US")}${row.unit ? ` ${escapeHtml(row.unit)}` : ""}` : safeText(row.value);
    return `<li><code>${safeText(row.key)}</code><span class="runtime-label">${safeText(row.label)}</span><strong>${val}</strong></li>`;
  }).join("");
  return `<section class="panel" aria-labelledby="operations-title" data-tab="overview">
<div class="section-heading"><div><div class="title-with-tip"><h2 id="operations-title">Capacity &amp; Runtime</h2>${renderHelpTip("Capacity & Runtime", "Shows store fill ratio against garbage-collection limits, gateway memory pressure, and active runtime timeouts.", "Read-only — change GC limits under Feature Controls.")}</div>
<p>How full each store is against <code>gc.maxMemoryCount</code>, what the last garbage-collection run did, whether the gateway process is under memory pressure, and the runtime limits in force. Read-only; the cap is changed on the Garbage Collection card, the limits in <a href="/config">OpenClaw config</a>.</p></div>${renderBadge(gc.enabled === false ? "disabled" : "enabled")}</div>
<div class="grid grid-2">
${renderSsrCapacityGaugesSvg(ops)}
<article class="card card-wide"><h3>Store size against the cap</h3><p class="hint">${gcSummary}</p>${gcMeta}
<div class="table-wrap"><table><thead><tr><th scope="col">Agent</th><th scope="col">Cards now</th><th scope="col">Cap</th><th scope="col">Used</th><th scope="col">DB size</th><th scope="col">Active at last gc</th><th scope="col">Archived last run</th></tr></thead><tbody>${agentRows || '<tr><td colspan="7">No agent stores observed.</td></tr>'}</tbody></table></div>
${safeInteger(gc.moreAgents, 0) > 0 ? `<p class="hint">${safeInteger(gc.moreAgents, 0)} smaller stores not listed.</p>` : ""}
${cap ? "" : '<p class="hint">No cap is set, so nothing is ever archived by count; the Used column stays empty.</p>'}</article>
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
  return `<section class="panel" aria-labelledby="workspace-matrix-title" data-tab="security">
<div class="section-heading"><div><h2 id="workspace-matrix-title">Workspace Matrix</h2><p>Workspace policy is on by default. Only durable overrides are listed.</p></div>${renderBadge(matrix.defaultEnabled === false ? "disabled" : "enabled")}</div>
<div class="table-wrap"><table><thead><tr><th scope="col">Agent</th><th scope="col">Workspace</th><th scope="col">PLUR1BUS</th><th scope="col">Revision</th></tr></thead><tbody>${rows || '<tr><td colspan="4">No workspace overrides. The default remains on.</td></tr>'}</tbody></table></div>
<div class="notice"><strong>When a workspace is off:</strong> automatic hooks pause only for that agent/workspace; stored cards remain intact and other workspaces are unaffected.<ul>${effects || "<li>No pause list available.</li>"}</ul><p>Use the typed workspace-policy action or CLI from the authenticated OpenClaw session surface to change an override.</p></div>
</section>`;
}

function renderCaptureChunkingSwitch(card, captureChunking, write, pending = null) {
  if (card !== "capture") return "";
  const mark = pending ? pendingMark(pending, "capture.chunking") : "";
  const active = asObject(captureChunking).mode;
  const options = CAPTURE_CHUNKING_CHOICES.map((choice) => {
    const label = `<div><span class="switch-label">${escapeHtml(choice.label)}</span><span class="switch-detail">${escapeHtml(choice.detail)}</span></div>`;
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
  const jevMark = pending ? pendingMark(pending, "capture.jevKey") : "";
  const jevStatus = '<p id="jev-key-status" role="status"><strong>Jev-Key:</strong> '
    + `<span class="badge badge-${configured ? "configured" : "missing"}">${configured ? "Schlüssel vorhanden" : "Kein Schlüssel hinterlegt"}</span>`
    + (configured ? ` <span>Quelle: ${sourceLabel}</span>` : "")
    + jevMark
    + '</p><p class="hint">Gilt für alle Agenten dieser PLUR1BUS-Installation. Ein Schlüssel in der Konfiguration hat Vorrang vor der Umgebung.</p>';
  const jevForms = write.mode === "all"
    ? `${formStart(write, "capture.jevKey.save", { className: "switch-form jev-form" })}`
      + '<label>Jev API key <input type="password" name="api_key" autocomplete="new-password" maxlength="1024" value=""></label>'
      + '<button type="submit" class="btn-primary">Save / Replace</button></form>'
      + `${source === "config" ? `${formStart(write, "capture.jevKey.remove", { className: "switch-form jev-form", confirm: "Remove the stored Jev API key from OpenClaw config?" })}<button type="submit" class="btn-danger">Remove stored key</button></form>` : ""}`
      + '<p class="hint">Leave blank to keep the key. Removal restores the configured environment fallback (TYPESAFE_API_KEY by default).</p>'
      + '<p class="hint" id="jev-key-bridge-status" role="status">Key editing needs Settings → Labs → Custom plugin UI and an operator with write access. If unavailable, use OpenClaw Config.</p>'
    : "";
  return `<fieldset class="feature-models"><legend>Storage mode${mark}</legend>`
    + `<p class="feature-note">How a captured turn is stored once it is long enough to split. Applies to new turns only. ${renderHelpTip("Capture Storage Mode", "Controls whether long turns are kept whole, split into parts, kept as both, or decided automatically via Jev.", "Saves to openclaw.json (~1 min plugin reload). Existing memories are untouched.")}</p>`
    + jevWarning
    + `<ul class="switch-list switch-stack">${options}</ul>`
    + jevStatus + jevForms
    + (write.mode === "all" ? "" : '<p class="hint">Set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config to switch here.</p>')
    + `</fieldset>`;
}

function renderModelCell(agent, feature, current, inherited, write, models, expanded = true, pending = null, viewAgent = "") {
  const id = `model-${agent.id}-${feature}`;
  const mark = pending ? pendingMark(pending, `model:${agent.id}.${feature}`) : "";
  const below = inherited ? `<span class="inherit">Inherits ${escapeHtml(inherited)}</span>` : "";
  if (!expanded) {
    const text = `<span class="inherit">${escapeHtml(inherited ? `Inherits ${inherited}` : "Inherits the OpenClaw route")}</span>`;
    if (write.mode !== "all") return `<td>${text}${mark}</td>`;
    const params = `edit=${encodeURIComponent(`${agent.id}.${feature}`)}${viewAgent ? `&agent=${encodeURIComponent(viewAgent)}` : ""}`;
    return `<td>${text}${mark} <a class="cell-edit" href="?${escapeHtml(params)}#llm-tasks-title">Change</a></td>`;
  }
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

function renderChatModelRow(agent, write, pending = null) {
  const chosen = typeof agent.chosen === "string" ? agent.chosen : "";
  const models = asArray(agent.models);
  const options = `<option value=""${chosen ? "" : " selected"}>Profile default</option>`
    + (chosen && !models.some((model) => model.id === chosen)
      ? `<option value="${escapeHtml(chosen)}" selected disabled>${escapeHtml(chosen)} (no longer allowed)</option>` : "")
    + renderModelOptions(models, chosen);
  const select = `<select name="chat_model" aria-label="${escapeHtml(`Chat model for ${agent.id}`)}"${write.mode === "all" ? "" : " disabled"}>${options}</select>`;
  const mark = pending ? pendingMark(pending, `chat:${agent.id}`) : "";
  const running = `<span class="hint">Running now: ${safeText(agent.running || "none")}${mark}</span>`;
  const control = write.mode === "all"
    ? `${formStart(write, "chat.model", { className: "switch-form inline-form" })}<input type="hidden" name="agent" value="${escapeHtml(agent.id)}">${select}<button type="submit">Save</button></form>`
    : select;
  return `<tr><th scope="row">${safeText(agent.label)}${agent.label !== agent.id ? ` <code>${safeText(agent.id)}</code>` : ""}${running}</th><td>${control}</td></tr>`;
}

function renderKnowledgeBudget(agent, write) {
  const budget = agent.knowledgeBudget;
  if (!budget) return "";
  const source = budget.source === "agent" ? "agent" : budget.source === "global" ? "global" : "default";
  const models = asArray(budget.fallbackModels);
  const fallbacks = models.length ? `Fallback models · ${escapeHtml(models.join(" → "))}` : "No fallback models";
  const label = `KNOWLEDGE.md output limit for ${agent.id}`;
  const field = `<input type="number" name="tokens" min="4000" max="128000" step="1" required value="${safeInteger(budget.cap, 32000)}" aria-label="${escapeHtml(label)}"${write.mode === "all" ? "" : " disabled"}>`;
  const start = () => `${formStart(write, "knowledge.budget", { className: "switch-form inline-form" })}<input type="hidden" name="agent" value="${escapeHtml(agent.id)}">`;
  const control = write.mode === "all"
    ? `${start()}${field}<button type="submit">Save</button></form>`
      + (source === "agent" ? `${start()}<input type="hidden" name="tokens" value="inherit"><button type="submit">Remove override</button></form>` : "")
    : field;
  return `<tr><th scope="row">${escapeHtml(label)}<span class="hint">${safeInteger(budget.cap, 32000)} tokens (${source}) · ${safeInteger(budget.capacityChars)} characters per call</span><span class="hint">${fallbacks}</span></th><td>${control}<span class="hint">4,000–128,000 tokens per call. Changes apply on the next run.</span></td></tr>`;
}

function renderChatModels(chatControls, write, pending = null) {
  const agents = asArray(asObject(chatControls).agents).filter((agent) => asObject(agent) && typeof agent.id === "string");
  if (!agents.length) return "";
  const rows = agents.map((agent) => renderChatModelRow(agent, write, pending) + renderKnowledgeBudget(agent, write)).join("");
  return `<section class="panel" aria-labelledby="chat-models-title" data-tab="models">
<div class="section-heading"><div><h2 id="chat-models-title">Chat model</h2>
<p>The model each workspace's chat agent answers with. Saving applies to new sessions after the configuration reload and releases pinned active sessions of that agent, so they follow from their next turn; heartbeat sessions keep their own model. The list holds the models the agent knows and <code>agents.defaults.modelPolicy.allow</code> admits. <strong>Profile default</strong> removes the choice; the agent keeps its current model until the next gateway start. ${write.mode === "all" ? "" : 'To change models here, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p></div></div>
<div class="table-wrap"><table><tbody>${rows}</tbody></table></div>
</section>`;
}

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
      ? `${formStart(write, "compaction.model", { className: "switch-form inline-form" })}<input type="hidden" name="agent" value="${escapeHtml(agent.id)}">${select}<button type="submit">Save</button></form>`
      : select;
    return `<tr><th scope="row">${safeText(agent.label)}${agent.label !== agent.id ? ` <code>${safeText(agent.id)}</code>` : ""}</th>`
      + `<td>${control}<span class="hint">Without a choice: ${safeText(fallback)}</span></td></tr>`;
  }).join("");
  return `<section class="panel" aria-labelledby="compaction-models-title" data-tab="models">
<div class="section-heading"><div><h2 id="compaction-models-title">Conversation compaction model</h2>
<p>The model that summarizes an agent's chat context when it fills up or on <code>/compact</code>. This is OpenClaw's conversation compaction, not the <strong>Memory compaction</strong> task below, which tidies the memory store at night. A choice is written to <code>agents.entries.&lt;id&gt;.compaction.model</code> and needs an OpenClaw version that knows this key; a chosen model is used exactly, without the session's fallback chain. ${write.mode === "all" ? "" : 'To change models here, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p></div></div>
<div class="table-wrap"><table><tbody>${rows}</tbody></table></div>
</section>`;
}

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
      ? `${formStart(write, "temperament.set", { className: "switch-form inline-form" })}<input type="hidden" name="agent" value="${escapeHtml(agent.id)}">${select}<button type="submit">Save</button></form>`
      : select;
    const shared = agent.id === "default"
      ? '<span class="hint">Subagents and every agent without its own row; <code>main</code> does not fall back to this. This row sets the mood only; dreams and reply style use only an agent\'s own choice.</span>'
      : "";
    const mark = pending ? pendingMark(pending, `temperament:${agent.id}`) : "";
    return `<tr><th scope="row">${safeText(agent.label)}${agent.label !== agent.id ? ` <code>${safeText(agent.id)}</code>` : ""}${shared}`
      + `<span class="hint">Running now: ${safeText(agent.running)}${mark}</span></th>`
      + `<td>${control}<div class="hint">Without a choice: ${safeText(agent.fallback)}</div></td></tr>`;
  }).join("");
  const legend = presets.map((preset) => `<dt>${safeText(preset.id)}</dt><dd>${safeText(preset.legend)}</dd>`).join("");
  return `<section class="panel" aria-labelledby="temperament-title" data-tab="models">
<div class="section-heading"><div><h2 id="temperament-title">Temperament</h2>
<p>How strongly each agent's mood reacts to a conversation and how long it lasts. An agent's own choice also colours its dreams and reply style. Same setting as <code>/plur1bus temperament</code>, stored under <code>emotion.temperaments.&lt;agent&gt;</code>. Saving reloads the plugin (about a minute); the current mood is kept. ${write.mode === "all" ? "" : 'To change it here, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p></div></div>
<div class="table-wrap"><table><tbody>${rows}</tbody></table></div>
<details class="legend"><summary>What the presets do</summary><dl>${legend}</dl>
<p>“Reacts ×1.5” moves the mood one and a half times as far per message; “mood lasts ×1.3” takes 1.3 times as long to settle back to the resting mood.</p></details>
</section>`;
}

const EXPERIENCE_COST_TEXT = Object.freeze({
  none: "No extra cost",
  "per-recall": "Costs when recalling",
  background: "Background LLM calls",
});

const EXPERIENCE_REASON_TEXT = Object.freeze({
  "global-off": "a single switch is explicitly off",
  "below-level": "not part of this level",
  "construction-bound": "needs a gateway restart or separate setup",
  differs: "differs from the level",
  "unknown-skillWorkshop": "Skill Workshop availability is unknown",
});

function experienceText(value) {
  const text = asObject(value);
  return typeof text.en === "string" && text.en ? text.en : typeof text.de === "string" ? text.de : "";
}

function renderExperiencePreviewHtml(preview, names) {
  const list = (label, ids, nameOf, attr) => (ids.length
    ? `<div><strong>${escapeHtml(label)} (${ids.length})</strong><ul ${attr}="true">${ids.map((id) => `<li>${safeText(nameOf(id))}</li>`).join("")}</ul></div>`
    : "");
  const noEffect = asArray(preview.noEffect).map((id) => {
    const warning = asArray(preview.warnings).find((w) => asObject(w).feature === id);
    const code = warning ? (warning.code === "needs-restart" ? "construction-bound" : String(warning.code)) : "";
    const reason = code.startsWith("requires-")
      ? `needs ${names.feature(code.slice("requires-".length))}`
      : EXPERIENCE_REASON_TEXT[code] || "";
    return reason ? `${names.feature(id)}: ${reason}` : names.feature(id);
  });
  const unknown = asArray(preview.warnings).filter((w) => asObject(w).code === "unknown-skillWorkshop").map((w) => String(asObject(w).feature));
  const empty = !asArray(preview.on).length && !asArray(preview.off).length
    && !asArray(preview.decisionOn).length && !asArray(preview.decisionOff).length;
  return `${preview.shadowedBy ? `<p class="hint" data-exp-shadowed="${escapeHtml(String(preview.shadowedBy))}">For now this choice changes nothing: another row takes precedence (${escapeHtml(names.level(preview.effectiveLevel))}).</p>` : ""}`
    + `${empty ? '<p class="hint">No feature changes.</p>' : ""}`
    + (unknown.length ? `<p class="hint" data-exp-unknown="true">Cannot be checked: ${unknown.map((id) => safeText(names.feature(id))).join(", ")} (${escapeHtml(EXPERIENCE_REASON_TEXT["unknown-skillWorkshop"])}; it only runs with the Skill Workshop).</p>` : "")
    + list("Switches on", asArray(preview.on), names.feature, "data-exp-on")
    + list("Switches off", asArray(preview.off), names.feature, "data-exp-off")
    + (noEffect.length ? `<div><strong>Belongs to the level but stays off (${noEffect.length})</strong><ul data-exp-noeffect="true">${noEffect.map((text) => `<li>${safeText(text)}</li>`).join("")}</ul></div>` : "")
    + list("Decision model also used for", asArray(preview.decisionOn), names.use, "data-exp-decision-on")
    + list("Decision model no longer used for", asArray(preview.decisionOff), names.use, "data-exp-decision-off")
    + (preview.needsRestart ? '<p class="hint">At least one feature needs a gateway restart or a separate setup before it runs.</p>' : "");
}

function experienceStateLabel(scope, names) {
  if (scope.state === "unchosen") return "Not chosen";
  if (scope.state === "custom") return `Own selection (nearest level ${names.level(scope.nearest)}, ${asArray(scope.deviations).length} deviations)`;
  const own = scope.kind === "global" || scope.source === "agent" || (scope.kind === "default" && scope.source === "default");
  return own
    ? `Level: ${names.level(scope.level)}`
    : `Level: ${names.level(scope.level)} (from ${scope.source === "default" ? "the row for agents without their own choice" : "the base level"})`;
}

function renderExperience(experience, write) {
  const exp = asObject(experience);
  const levels = asArray(exp.levels).filter((level) => asObject(level) && typeof level.id === "string");
  const scopes = asArray(exp.scopes).filter((scope) => asObject(scope) && typeof scope.id === "string");
  if (!levels.length || !scopes.length) return "";
  const levelById = new Map(levels.map((level) => [level.id, level]));
  const featureById = new Map(asArray(exp.features).map((f) => [asObject(f).id, f]));
  const useById = new Map(asArray(exp.decisionUses).map((u) => [asObject(u).id, u]));
  const names = {
    level: (id) => experienceText(asObject(levelById.get(id)).name) || String(id || ""),
    feature: (id) => experienceText(asObject(featureById.get(id)).text) || String(id),
    use: (id) => experienceText(asObject(useById.get(id)).text) || String(id),
  };
  const writable = write.mode === "all";
  const title = (scope) => (scope.kind === "global" ? "Base level (all agents)"
    : scope.kind === "default" ? "Agents without their own choice" : String(scope.label || scope.id));
  const blocks = scopes.map((scope) => {
    const cards = levels.map((level) => {
      const preview = asObject(asObject(scope.previews)[level.id]);
      const chosen = scope.chosen === level.id;
      const unmeasured = asArray(level.unmeasured).length;
      const requires = asArray(level.requires).map((req) => {
        const r = asObject(req);
        const met = r.met === true ? "available" : r.met === false ? "missing" : "unknown";
        return `<li data-exp-req="${escapeHtml(String(r.id))}">${safeText(experienceText(r.text))} (${met})</li>`;
      }).join("");
      const apply = writable
        ? `${formStart(write, "experience.set", { className: "switch-form inline-form", confirm: `Apply ${names.level(level.id)} to ${title(scope)}? It takes effect with the next turn or job.` })}`
          + `<input type="hidden" name="scope" value="${escapeHtml(scope.id)}"><input type="hidden" name="level" value="${escapeHtml(level.id)}">`
          + `<button type="submit"${chosen ? " disabled" : ""}>${chosen ? "Chosen" : "Apply"}</button></form>`
        : "";
      return `<div class="exp-level${chosen ? " is-chosen" : ""}" data-exp-level="${escapeHtml(level.id)}">`
        + `<h4>${safeText(experienceText(level.name))}</h4>`
        + `<p>${safeText(experienceText(level.tagline))}</p>`
        + `<p class="hint"><span data-exp-cost="${escapeHtml(String(level.cost))}">${escapeHtml(EXPERIENCE_COST_TEXT[level.cost] || "")}</span>`
        + `${unmeasured ? ` · <span data-exp-unmeasured="${unmeasured}">${unmeasured} unmeasured</span>` : ""}</p>`
        + `${requires ? `<ul class="hint">${requires}</ul>` : ""}`
        + `<details class="legend"><summary>Preview</summary>${renderExperiencePreviewHtml(preview, names)}</details>`
        + `${apply}</div>`;
    }).join("");
    const reset = writable && scope.chosen
      ? `${formStart(write, "experience.set", { className: "switch-form inline-form" })}<input type="hidden" name="scope" value="${escapeHtml(scope.id)}"><input type="hidden" name="level" value="">`
        + `<button type="submit" data-exp-reset="${escapeHtml(scope.id)}">Remove choice</button></form>`
      : "";
    const deviations = scope.state === "custom"
      ? `<details class="legend"><summary>Deviations (${asArray(scope.deviations).length})</summary><ul>${asArray(scope.deviations).map((d) => {
        const item = asObject(d);
        const code = String(item.reason || "");
        const reason = code.startsWith("requires-") ? `needs ${names.feature(code.slice("requires-".length))}` : EXPERIENCE_REASON_TEXT[code] || "differs from the level";
        return `<li>${safeText(names.feature(item.feature))}: ${escapeHtml(reason)}</li>`;
      }).join("")}</ul></details>`
      : "";
    return `<div class="exp-scope" data-exp-scope="${escapeHtml(scope.id)}"><h3>${safeText(title(scope))}${scope.kind === "agent" && scope.label && scope.label !== scope.id ? ` <code>${safeText(scope.id)}</code>` : ""}</h3>`
      + `<p class="hint" data-exp-state="${escapeHtml(String(scope.state))}">${escapeHtml(experienceStateLabel(scope, names))}</p>${deviations}`
      + `<div class="exp-levels">${cards}</div>${reset}</div>`;
  }).join("");
  return `<section class="panel" aria-labelledby="experience-title" data-tab="models">
<div class="section-heading"><div><h2 id="experience-title">PLUR1BUS Experience</h2>
<p>Choose how much your agents do on their own. A level switches whole groups of features on or off without touching the single switches; pick it for all agents or per agent. <strong>Takes effect immediately</strong>, from the next turn or job: no restart and no plugin reload. ${write.mode === "all" ? "" : 'To change it here, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p></div></div>
${exp.unchosen === true ? '<div class="notice" data-exp-banner="unchosen"><strong>No level chosen yet.</strong> Everything runs as before, which matches Alive; the recall filter also runs with a TypeSafe key. Choose a level to change that.</div>' : ""}
${blocks}
</section>`;
}

function renderSubagentModels(subagentControls, write, pending = null) {
  const workspaces = asArray(asObject(subagentControls).workspaces).filter((ws) => asObject(ws) && typeof ws.id === "string");
  const blocks = workspaces.map((ws) => {
    const agents = asArray(ws.agents).filter((agent) => asObject(agent) && typeof agent.id === "string");
    if (!agents.length) return "";
    const rows = agents.map((agent) => renderChatModelRow(agent, write, pending) + renderKnowledgeBudget(agent, write)).join("");
    return `<details class="matrix-tasks"><summary>Subagents of ${safeText(ws.label)} (${agents.length})</summary>`
      + `<div class="table-wrap"><table><tbody>${rows}</tbody></table></div></details>`;
  }).filter(Boolean).join("");
  if (!blocks) return "";
  return `<section class="panel" aria-labelledby="subagent-models-title" data-tab="models">
<div class="section-heading"><div><h2 id="subagent-models-title">Subagent models</h2>
<p>The model each subagent of a workspace answers with. Saving works like the chat model above: new sessions after the configuration reload, pinned active sessions of that subagent are released.</p></div></div>
${blocks}
</section>`;
}

function renderLlmTaskMatrix(modelControls, settings, write, pending = null, view = {}) {
  const controls = asObject(modelControls);
  const all = asArray(controls.agents).filter((agent) => asObject(agent) && typeof agent.id === "string");
  if (!all.length) return "";
  const tabbed = all.length > MATRIX_MAX_COLUMNS;
  const chosen = tabbed ? (all.find((agent) => agent.id === view.agent) || all[0]) : null;
  const agents = tabbed ? [chosen] : all;
  const viewAgent = tabbed ? chosen.id : "";
  const catalogue = [...new Map(all.flatMap((agent) => asArray(agent.models)).map((model) => [model.id, model])).values()];
  const hostDefault = asArray(asObject(asObject(settings).byCard)["llm-tasks"]).find((setting) => setting?.id === "llmRouter.defaultModel");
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
    return renderModelCell(agent, task.id, current, inherited, write, asArray(agent.models), Boolean(current) || write.edit === `${agent.id}.${task.id}`, pending, viewAgent);
  }).join("")}</tr>`).join("");
  const overridden = all.reduce((n, agent) => n + asArray(agent.features).filter((f) => f.model).length, 0);
  const selection = controls.selection === "configured"
    ? "Columns follow <code>llmRouter.dashboardAgents</code>."
    : "Agents are the standing ones (those with a heartbeat) plus any agent with a saved choice; set <code>llmRouter.dashboardAgents</code> to pick others.";
  const taskTable = `<div class="table-wrap matrix"><table><thead>${head}</thead><tbody>${taskRows}</tbody></table></div>`;
  return `<section class="panel" aria-labelledby="llm-tasks-title" data-tab="models">
<div class="section-heading"><div><h2 id="llm-tasks-title">LLM Tasks</h2>
<p>Which model each agent uses for PLUR1BUS's background tasks — not for chatting. A task choice beats the agent default, the agent default beats the background default above, and that beats every route from the config file. <strong>Inherit</strong> removes the choice; the line under each field says what runs instead. Models marked † are not yet in the plugin's model permissions; saving one grants exactly that model. ${selection} ${write.mode === "all" ? "Changes go through OpenClaw's normal configuration reload, which takes about a minute." : 'To change models here, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p>
<p class="summary" role="status">${escapeHtml(`${all.length} agent${all.length === 1 ? "" : "s"}, ${all.filter((a) => a.agentDefault).length} with a default, ${overridden} task override${overridden === 1 ? "" : "s"}`)}</p></div></div>
${hostDefaultRow}${tabs}
<div class="table-wrap matrix"><table><thead>${head}</thead><tbody>${defaultRow}</tbody></table></div>
${tabbed ? taskTable : `<details class="matrix-tasks"${overridden || write.edit ? " open" : ""}><summary>Per-task overrides (${tasks.length} tasks)</summary>${taskTable}</details>`}
</section>`;
}

function settingLabel(setting, value) {
  if (setting.type === "boolean") return value ? "On" : "Off";
  if (setting.type === "enum") return value === true ? "On" : value === false ? "Off" : String(value);
  return value === null || value === undefined || value === "" ? "not set" : String(value);
}

export function renderSettingRow(setting, write, models = [], pending = null) {
  const id = `setting-${setting.id.replaceAll(/[^A-Za-z0-9_-]/g, "-")}`;
  const value = setting.value;
  const step = setting.integer === false ? "any" : "1";
  const unit = typeof setting.unit === "string" ? setting.unit : (setting.range ? "ms" : "");
  const unitSuffix = unit ? ` ${escapeHtml(unit)}` : "";
  let field;
  if (setting.type === "number" && setting.range) {
    const min = Number.isFinite(setting.min) ? setting.min : 0;
    const max = Number.isFinite(setting.max) ? setting.max : Math.max(min, 100);
    const numericValue = safeFinite(value);
    const position = numericValue === null ? min : Math.max(min, Math.min(max, numericValue));
    field = `<input type="range" id="${escapeHtml(id)}" name="value" value="${position}" min="${min}" max="${max}" step="${step}" data-unit="${escapeHtml(unit)}"${write.mode === "all" ? "" : " disabled"}>`
      + `<output for="${escapeHtml(id)}">${position}${unitSuffix}</output>`;
    if (numericValue === null) {
      field += `<span class="hint">Running now: not set</span>`;
    } else if (position !== numericValue) {
      field += `<span class="hint">Running now: ${safeText(numericValue)}${unitSuffix}</span>`;
    }
  } else if (setting.type === "number") {
    const numVal = safeFinite(value);
    field = `<input type="number" id="${escapeHtml(id)}" name="value" value="${numVal === null ? "" : escapeHtml(String(numVal))}"${Number.isFinite(setting.min) ? ` min="${setting.min}"` : ""}${Number.isFinite(setting.max) ? ` max="${setting.max}"` : ""} step="${step}"${write.mode === "all" ? "" : " disabled"}>`
      + (unit ? `<span class="hint">${escapeHtml(unit)}</span>` : "");
  } else if (setting.type === "model") {
    const current = typeof value === "string" ? value : "";
    field = `<select id="${escapeHtml(id)}" name="value"${write.mode === "all" ? "" : " disabled"}><option value=""${current ? "" : " selected"}>No host-wide default</option>`
      + (current && !models.some((model) => model.id === current) ? `<option value="${escapeHtml(current)}" selected disabled>${escapeHtml(current)} (no longer configured)</option>` : "")
      + renderModelOptions(models, current, { permissions: true }) + "</select>";
  } else {
    const values = asArray(setting.values);
    const isBool = setting.type === "boolean";
    const toggleAttr = write.mode === "all" && isBool ? ' data-auto-toggle="boolean"' : "";
    const hasMatch = values.some((candidate) => candidate === value);
    field = `<select id="${escapeHtml(id)}" name="value"${toggleAttr}${write.mode === "all" ? "" : " disabled"}>`
      + (!hasMatch && value !== null && value !== undefined && value !== ""
        ? `<option value="${escapeHtml(String(value))}" selected disabled>${escapeHtml(String(value))} (custom)</option>`
        : "")
      + values.map((candidate) => `<option value="${escapeHtml(String(candidate))}"${candidate === value ? " selected" : ""}>${escapeHtml(settingLabel(setting, candidate))}</option>`).join("") + "</select>";
  }
  const mark = pending ? pendingMark(pending, setting.id) : "";
  const tipBody = typeof setting.help === "string" && setting.help
    ? setting.help
    : (typeof setting.hint === "string" && setting.hint ? setting.hint : `Controls ${setting.id}.`);
  const settingTip = renderHelpTip(setting.label, tipBody, "Saves to openclaw.json and triggers ~1 min plugin reload.");
  const label = `<div class="setting-label-row">${settingTip}<label for="${escapeHtml(id)}">${safeText(setting.label)}${mark}${setting.hint ? `<span class="hint">${safeText(setting.hint)}</span>` : ""}</label></div>`;
  if (write.mode !== "all") return `<div class="setting-row">${label}<div class="setting-field">${field}</div></div>`;
  const lockField = () => field.replace(/^<(select|input)\b/, "<$1 disabled").replace(/ data-auto-toggle="boolean"/, "");
  if (setting.fixed === true) {
    return `<div class="setting-row is-fixed">${label}<div class="setting-field">${lockField()}<p class="hint">Fixed: PLUR1BUS allows only this value. / Fest eingestellt: PLUR1BUS lässt nur diesen Wert zu.</p></div></div>`;
  }
  if (setting.guarded === true) {
    const locked = lockField();
    return `<div class="setting-row is-guarded">${label}<div class="setting-field">${locked}${adminOnlyHint()}</div></div>`;
  }
  return `<div class="setting-row">${label}${formStart(write, "setting.set")}<input type="hidden" name="setting" value="${escapeHtml(setting.id)}"><div class="setting-field">${field}<button type="submit">Save</button></div></form></div>`;
}

function renderCardSettings(card, settings, write, pending) {
  const rows = asArray(asObject(asObject(settings).byCard)[card]).filter((setting) => asObject(setting) && typeof setting.id === "string");
  if (!rows.length) return "";
  const off = rows.some((setting) => setting.id === "recall.supersession.mode" && setting.value === "off");
  const primary = rows.filter((setting) => setting.tier !== "advanced");
  const advanced = rows.filter((setting) => setting.tier === "advanced");
  const primaryHtml = primary.length
    ? `<div class="settings">${primary.map((setting) => renderSettingRow(setting, write, [], pending)).join("")}${off ? '<p class="hint">Supersession lookup is off.</p>' : ""}</div>`
    : (off ? '<p class="hint">Supersession lookup is off.</p>' : "");
  const advancedHasPending = pending && advanced.some((setting) => pending.ids.has(setting.id));
  const advancedHtml = advanced.length
    ? `<details class="adv-drawer"${advancedHasPending ? " open" : ""}><summary>Advanced settings (${advanced.length})</summary><div class="settings">${advanced.map((setting) => renderSettingRow(setting, write, [], pending)).join("")}</div></details>`
    : "";
  return primaryHtml + advancedHtml;
}

export function renderSupersessionRecall(summary) {
  if (!summary?.total) return "";
  const agents = asArray(summary.byAgent).filter((entry) => asObject(entry));
  const showBackfill = agents.some((counts) => Boolean(counts.backfill));
  const causes = (counts) => {
    const c = asObject(counts);
    return counts && typeof counts === "object"
      ? `timeout ${safeInteger(c.timeout, 0)}, provider ${safeInteger(c.provider, 0)}, invalid ${safeInteger(c.invalid, 0)}`
      : "—";
  };
  const formatCursor = (raw) => {
    if (!raw) return "—";
    const date = new Date(raw);
    return Number.isFinite(date.getTime()) ? escapeHtml(date.toISOString()) : "—";
  };
  const backfillCells = (progress) => {
    if (!showBackfill) return "";
    if (!progress || typeof progress !== "object") return "<td>—</td><td>—</td><td>—</td><td>—</td><td>—</td><td>—</td>";
    const rows = `${safeInteger(progress.checkedRows, 0)} checked, ${safeInteger(progress.eligibleRows, 0)} eligible`;
    return `<td>${rows}${progress.enabled ? "" : " (paused)"}</td><td>${safeInteger(progress.callsToday, 0)}</td><td>${formatCursor(progress.cursorAt)}</td><td>${progress.done ? "Yes" : "No"}</td><td>${safeInteger(progress.openFailures, 0)} open / ${safeInteger(progress.finalFailures, 0)} final</td><td>${causes(progress.failures)}</td>`;
  };
  const row = (label, rawCounts) => {
    const counts = asObject(rawCounts);
    const avgMs = safeFinite(counts.avgMs);
    const maxMs = safeFinite(counts.maxMs);
    const timeoutRate = safeFinite(counts.timeoutRate);
    return `<tr><th scope="row">${safeText(label)}</th><td>${safeInteger(counts.recalls, 0)}</td>`
      + `<td>${avgMs === null ? "—" : `${avgMs.toFixed(1)} ms`}</td><td>${maxMs === null ? "—" : `${maxMs} ms`}</td>`
      + `<td>${safeInteger(counts.timeouts, 0)} (${timeoutRate === null ? "—" : `${(timeoutRate * 100).toFixed(1)}%`})</td>`
      + `<td>${safeInteger(counts.marked, 0)} (${safeInteger(counts.plannedMarked, 0)} planned)</td><td>${safeInteger(counts.inserted, 0)} (${safeInteger(counts.plannedInserted, 0)} planned)</td>`
      + `<td>${causes(counts.scanFailures)}</td>${backfillCells(counts.backfill)}</tr>`;
  };
  return `<article class="card" style="margin-top:12px" aria-labelledby="supersession-recall-title">
<h3 id="supersession-recall-title">Supersession since gateway start</h3>
<p class="hint">Lookup counts reset when the gateway process restarts. Planned changes include those measured in shadow mode.${showBackfill ? " Forward and backfill failure counts and backfill progress are kept on disk." : ""}</p>
${renderSsrSupersessionChartSvg(summary)}
<div class="table-wrap"><table><thead><tr><th scope="col">Agent</th><th scope="col">Lookups</th><th scope="col">Average</th><th scope="col">Longest</th><th scope="col">Timeouts</th><th scope="col">Marked</th><th scope="col">Inserted</th><th scope="col">Forward failures</th>${showBackfill ? '<th scope="col">Backfill rows</th><th scope="col">Calls today (UTC)</th><th scope="col">Backfill cursor (UTC)</th><th scope="col">Done</th><th scope="col">Open / final</th><th scope="col">Backfill failures</th>' : ""}</tr></thead>
<tbody>${agents.map((counts) => row(counts.agentId, counts)).join("")}</tbody><tfoot>${row("Total", summary.total)}</tfoot></table></div>
</article>`;
}

function renderFeatureControls(values, captureChunking, settings, write = writeContext(null), pending = null, supersessionRecall = null) {
  const cards = asArray(values).filter((entry) => asObject(entry));
  const counts = { enabled: 0, degraded: 0, disabled: 0 };
  const byCardSettings = asObject(asObject(settings).byCard);
  const rendered = cards.map((entry) => {
    const state = entry.effective === true ? "enabled" : entry.configured === true ? "degraded" : "disabled";
    counts[state] += 1;
    const category = inferFeatureCategory(entry);
    const purpose = typeof entry.purpose === "string" && entry.purpose ? entry.purpose : "";
    const dependencies = asArray(entry.dependencies)
      .map((dependency) => `<code>${safeText(dependency)}</code>`).join(" ");
    const reason = typeof entry.reason === "string" && entry.reason ? entry.reason : "";
    const cardRows = asArray(byCardSettings[entry.id]);
    const hasPending = Boolean(pending && (
      cardRows.some((s) => pending.ids.has(s?.id))
      || (entry.id === "capture" && (pending.ids.has("capture.chunking") || pending.ids.has("capture.jevKey")))
    ));
    const searchTokens = [
      entry.id,
      entry.label,
      category,
      purpose,
      ...cardRows.map((s) => `${s?.id || ""} ${s?.label || ""}`),
    ].join(" ").toLowerCase();
    const details = [
      purpose ? `<p class="feature-purpose">${escapeHtml(purpose)}</p>` : "",
      reason ? `<p class="feature-note"><span class="label">Blocked by</span> <code>${escapeHtml(reason)}</code></p>` : "",
      dependencies ? `<p class="feature-note"><span class="label">Needs</span> ${dependencies}</p>` : "",
    ].join("");
    const cardEffect = state === "degraded" && reason
      ? `Currently blocked by ${reason}.`
      : "Changes save to openclaw.json and take effect after ~1 min plugin reload.";
    const cardTip = purpose ? renderHelpTip(entry.label, purpose, cardEffect) : "";
    const cardDomId = entry.id ? ` id="feature-card-${escapeHtml(String(entry.id).replaceAll(/[^A-Za-z0-9_-]/g, "-"))}"` : "";
    return `<li class="card feature-card"${cardDomId} data-card-id="${escapeHtml(entry.id || "")}" data-category="${escapeHtml(category)}" data-state="${escapeHtml(state)}" data-pending="${hasPending ? "1" : "0"}" data-search="${escapeHtml(searchTokens)}"><div class="card-heading"><div class="title-with-tip"><h3>${safeText(entry.label)}</h3>${cardTip}</div>${renderBadge(state)}</div>${details}${renderCaptureChunkingSwitch(entry.id, captureChunking, write, pending)}${renderCardSettings(entry.id, settings, write, pending)}</li>`;
  }).join("");
  const summary = `${counts.enabled} running, ${counts.degraded} blocked, ${counts.disabled} off`;
  const toolbar = write.mode !== "off" && cards.length > 0
    ? `<div class="toolbar" data-feature-toolbar>`
      + `<div class="chip-group" role="group" aria-label="Filter features by category">`
      + FEATURE_CATEGORIES.map(([id, label], idx) => `<button type="button" class="chip${idx === 0 ? " is-active" : ""}" data-feature-cat="${id}">${escapeHtml(label)}</button>`).join("")
      + `</div>`
      + `<div class="chip-group" role="group" aria-label="Filter features by state">`
      + [["all", "Any state"], ["enabled", "Running"], ["degraded", "Blocked"], ["disabled", "Off"], ["pending", "Pending"]].map(([id, label], idx) =>
          `<button type="button" class="chip${idx === 0 ? " is-active" : ""}" data-feature-state="${id}">${escapeHtml(label)}</button>`).join("")
      + `<input type="search" data-feature-search placeholder="Search features &amp; switches…" aria-label="Search features and switches">`
      + `</div></div>`
    : "";
  return `<section class="panel" aria-labelledby="feature-controls-title" data-tab="features">
<div class="section-heading"><div><h2 id="feature-controls-title">Feature Controls</h2>
<p>Most PLUR1BUS features are opt-out: an absent switch means on, only an explicit <code>enabled: false</code> turns one off; a card marked "off by default" is the exception. <strong>Running</strong> is active, <strong>blocked</strong> is switched on but held back by a dependency, <strong>off</strong> is switched off. ${write.mode === "all" ? 'Each card carries its switch and its operating decisions; the thresholds stay in <a href="/config">OpenClaw config</a>.' : 'Switches and decisions are shown here; to change them, set <code>controlUi.writeActions</code> to <code>all</code> in OpenClaw config.'}</p>
<p>Which model a task uses is chosen per agent under <a href="#llm-tasks-title">LLM Tasks</a>.</p>
<p class="summary" role="status">${escapeHtml(summary)}</p></div></div>
${toolbar}
<ul class="grid grid-3 card-list">${rendered || '<li class="empty">Feature cards are not available.</li>'}</ul>
${renderSupersessionRecall(supersessionRecall)}
</section>`;
}

function renderSkillAdminHint(label) {
  return `<div class="skill-admin-action"><span class="label">${escapeHtml(label)}</span> ${adminOnlyHint()}</div>`;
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
    if (status === "pending_review") {
      // Every skill action runs on the plugin's operator.admin client; the
      // HTTP page holds no admin scope.
      actions.push(renderSkillAdminHint(proposal.bound ? (proposal.targetArchived === true ? "Restore and approve / Decline" : "Approve / Decline") : "Decline"));
    } else if (status === "activation_partial") {
      actions.push(renderSkillAdminHint("Finish approval / Withdraw"));
    } else {
      actions.push(renderSkillAdminHint("Withdraw"));
    }
  }
  const notes = [];
  if (status === "pending_review" && !proposal.bound) {
    notes.push("No Workshop binding: mined before the Workshop integration, so it can only be declined (needs operator.admin).");
  }
  if (status === "active" && proposal.location === "workshop") {
    notes.push("Applied through the OpenClaw Skill Workshop. Withdraw archives it in the Workshop (restorable) and blocks the name for future mining.");
  }
  // 7.27.0 (Workshop sync option, confidence floor): read-only hints, present only when the data supplied them.
  const hostBadges = [];
  if (status === "pending_review" && proposal.targetArchived === true) {
    hostBadges.push(renderBadge("attention", "Target archived"));
    notes.push("The skill this extension belongs to is archived in the Workshop, so it cannot be approved directly. Restore and approve it in the dashboard app or with /plur1bus skills restore (needs operator.admin).");
  } else if (status === "active" && proposal.hostState === "archived") {
    hostBadges.push(renderBadge("attention", "Archived in the Workshop"));
  } else if (status === "active" && proposal.hostState === "missing") {
    hostBadges.push(renderBadge("optional", "Not found in the Workshop"));
  }
  if (proposal.autoApplyHold === "low_confidence_for_auto_apply") {
    const have = Number.isFinite(proposal.confidence) ? `${Math.round(proposal.confidence * 100)} %` : "unknown";
    const floor = Number.isFinite(proposal.autoApplyMinConfidence) ? `${Math.round(proposal.autoApplyMinConfidence * 100)} %` : "unknown";
    notes.push(`Waiting for approval: confidence ${have} is below the ${floor} floor for automatic apply.`);
  }
  const search = `${proposal.title || ""} ${proposal.skillName || ""} ${proposal.category || ""} ${proposal.description || ""} ${agentId}`.toLowerCase();
  return `<li class="card skill-card" data-skill-status="${escapeHtml(status)}" data-search="${escapeHtml(search)}">
<div class="card-heading"><h3>${escapeHtml(proposal.title)}</h3>${renderBadge(status, SKILL_STATUS_LABEL[status])}${hostBadges.join("")}</div>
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

const SKILL_HOST_MODE_LABELS = Object.freeze({
  auto: "Curator archives after 30 days (auto)",
  propose: "Curator: drafts only (propose)",
  off: "Learning off (off)",
  unknown: "unknown",
});

/** Escaped text with `command` spans as code elements (the text is escaped first, so nothing else becomes markup). */
function codeSpansHtml(text) {
  return escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>");
}

/** Read-only line of the optional Workshop sync for one agent; the page has no admin actions. */
function renderSkillHostLine(host) {
  const info = asObject(host);
  const counts = asObject(info.counts);
  const when = Number.isFinite(info.lastSyncAt) && info.lastSyncAt > 0 ? new Date(info.lastSyncAt).toISOString() : "not yet";
  const warnings = [];
  if (info.lastError) warnings.push(`last error: ${asObject(info.lastError).code || "unknown"}`);
  if (info.gap) warnings.push(`change list ${asObject(info.gap).kind === "feed_reset" ? "was reset" : "has a gap"}`);
  return `<p class="hint skill-host-sync" data-skill-host-sync="true"><span class="label">Workshop sync</span> last sync ${escapeHtml(when)} · host mode ${escapeHtml(SKILL_HOST_MODE_LABELS[info.hostMode] || SKILL_HOST_MODE_LABELS.unknown)} · ${Number(counts.archived) || 0} archived (${Number(counts.curatorArchived) || 0} by the curator) · ${Number(counts.foreignDrafts) || 0} foreign drafts${warnings.length ? ` · ${escapeHtml(warnings.join(", "))}` : ""}</p>`;
}

/** The host mode of the Skill Workshop with its source; `unknown` is shown as such, never read as auto or propose. */
function hostModeLine(status) {
  const base = describeHostSkillWorkshopState({ mode: status.hostMode, source: status.hostModeSource }, "en");
  return status.hostModeConfig && status.hostModeObserved
    ? `${base}; config says ${status.hostModeConfig}, host reports ${status.hostModeObserved}`
    : base;
}

/** With `skillMiner.autoApply = host`, only an explicit `auto` switches auto-apply on. */
function autoApplyHostHint(status) {
  return status.mode === "host" && status.autoApply !== true && (status.hostModeSource === "default" || status.hostModeSource === "invalid") && status.hostMode === "auto"
    ? ". Auto-apply stays off: the host mode is not set explicitly"
    : "";
}

function renderSkillWorkshop(value, write = writeContext(null)) {
  const status = asObject(value);
  const counts = asObject(status.counts);
  const available = status.available === true;
  const modeText = status.mode === "on"
    ? "always on (skillMiner.autoApply = on)"
    : status.mode === "off"
      ? "off (skillMiner.autoApply = off): every mined skill waits here for approval"
      : `follows the host (skillMiner.autoApply = host, host Skill Workshop mode = ${escapeHtml(hostModeLine(status))})${autoApplyHostHint(status)}`;
  const summary = `${Number(counts.pending) || 0} pending, ${Number(counts.active) || 0} active, ${Number(counts.rejected) || 0} declined`;
  const workspaces = asArray(status.workspaces);
  const defaultCode = asObject(status.skillDefault)?.notice;
  const defaultNotice = defaultCode ? `<p class="hint" data-skill-default-notice="${escapeHtml(defaultCode)}">${codeSpansHtml(skillCuratorNoticeText(defaultCode, "en"))}</p>` : "";
  const groups = workspaces.map((workspace) => {
    const agents = asArray(workspace.agents).map((agent) => {
      const cards = asArray(agent.proposals).map((proposal) => renderSkillCard(proposal, agent.agentId, write, available)).join("");
      return `<h4>Agent <code>${escapeHtml(agent.agentId)}</code></h4>${agent.host ? renderSkillHostLine(agent.host) : ""}<ul class="grid grid-2 card-list">${cards || '<li class="empty">No open or active mined skills.</li>'}</ul>`;
    }).join("");
    return `<div class="skill-group"><h3>Workspace <code>${escapeHtml(workspace.id)}</code></h3>${agents}</div>`;
  }).join("");
  const readOnlyNote = !write.skills
    ? `<p class="hint">Approve, decline and withdraw need <code>controlUi.writeActions: "all"</code>; this page is ${write.mode === "off" ? "read-only" : "limited to reranker switching"}.</p>`
    : !available
      ? '<p class="hint">The OpenClaw Skill Workshop capability is unavailable, so proposals cannot be applied or rejected from here.</p>'
      : "";
  const toolbar = write.mode !== "off" && workspaces.length > 0
    ? `<div class="toolbar" data-skill-toolbar><div class="chip-group" role="group" aria-label="Filter mined skills">`
      + [["all", "All"], ["pending_review", "Pending"], ["active", "Active"]].map(([id, label], idx) =>
          `<button type="button" class="chip${idx === 0 ? " is-active" : ""}" data-skill-filter="${id}">${escapeHtml(label)}</button>`).join("")
      + `</div><input type="search" data-skill-search placeholder="Filter skills…" aria-label="Filter mined skills"></div>`
    : "";
  return `<section class="panel" aria-labelledby="skill-workshop-title" data-tab="skills">
<div class="section-heading"><div><div class="title-with-tip"><h2 id="skill-workshop-title">Mined Skills</h2>${renderHelpTip("Mined Skills", "Recurring workflows mined every night from corroborated memories and staged as OpenClaw Skill Workshop drafts.", "Approve activates for future sessions; Decline or Withdraw blocks the skill name.")}</div>
<p>The Skill Miner runs every night per agent, clusters corroborated memories of the last 30 days, and lets the model extract procedures that recurred. Each result is filed as a draft in the OpenClaw Skill Workshop. <strong>Approve</strong> applies the draft to the agent's Workshop directory, so future sessions can follow it, and marks its evidence as corroborated. <strong>Decline</strong> rejects the draft and blocks the name for future mining. <strong>Withdraw</strong> removes an already applied skill. Auto-apply: ${modeText}.</p>
<p class="summary" role="status">${escapeHtml(summary)}</p>${readOnlyNote}${defaultNotice}</div></div>
${toolbar}
${groups || '<p class="empty">No mined skills yet. The next nightly run files its findings here.</p>'}
</section>`;
}

function renderObsidianVault(value) {
  const vault = asObject(value) || {};
  const count = safeInteger(vault.configuredCount) ?? (vault.configured === true ? 1 : 0);
  const targets = `${count} target${count === 1 ? "" : "s"}`;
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
  return `<section class="panel" aria-labelledby="obsidian-title" data-tab="security">
<div class="section-heading"><div><h2 id="obsidian-title">Obsidian Target</h2>
<p>${escapeHtml(summary)} ${escapeHtml(found)} Paths are deliberately not shown here &mdash; run the detect command to see them on your own machine. Changing the target happens through the CLI: the confirmation is a one-time, identity-bound step, so a single click on a web page must not be able to bind a target.</p></div>
${renderBadge(state)}</div>
<div class="table-wrap"><table><thead><tr><th scope="col">Command</th><th scope="col">What it does</th></tr></thead><tbody>${rows}</tbody></table></div>
</section>`;
}

function renderCredentials(value) {
  const credentials = asObject(value);
  const definitions = [
    ...CREDENTIAL_UI_DEFINITIONS,
    ...OPTIONAL_CREDENTIAL_UI_DEFINITIONS.filter(([key]) => Object.hasOwn(credentials, key)),
  ];
  const rows = definitions.map(([key, label, defaultPath, purpose]) => {
    const credential = asObject(credentials[key]);
    const status = stateName(credential.status);
    const rawSource = typeof credential.source === "string" && credential.source ? credential.source : null;
    const source = rawSource === "host_route"
      ? "OpenClaw default route"
      : rawSource === "env_default"
        ? "environment (default variable)"
        : rawSource === "env_unused"
          ? "environment variable set, not named in the config"
          : rawSource;
    const resolvedPath = typeof credential.path === "string" && credential.path ? credential.path : defaultPath;
    const path = rawSource === "env_default" ? `env ${resolvedPath}` : resolvedPath;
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
  return `<section class="panel" aria-labelledby="credentials-title" data-tab="security">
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
      control = `<label for="dimension-${safeText(profile.id)}">Verified presets</label><select id="dimension-${safeText(profile.id)}" disabled aria-label="Dimensions for ${safeText(profile.model)}">${options}</select>`;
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
  return `<section class="panel" aria-labelledby="embedding-dimension-planner-title" data-tab="embeddings"><div class="section-heading"><div><h2 id="embedding-dimension-planner-title">Embedding Dimension Planner</h2><p>Model-dependent choices for re-embedding. JinaAI v3 and JinaAI v5 Text Nano are embedding models; the separate JinaAI and BGE rerankers do not define memory-vector dimensions.</p></div></div>${migrationAdvice}<div class="grid grid-3">${cards || '<p class="empty">No verified dimension profiles are available.</p>'}</div><div class="notice"><strong>Read-only planning controls.</strong> Apply a target only through the confirmed operator-admin re-embedding action. A reload restores the persisted active or migration state.</div></section>`;
}

function renderEmbeddingProfileSwitch(write, preparation) {
  if (!write.embedding) return "";
  const active = asObject(preparation).profileId;
  const catalog = write.embeddingProfiles && write.embeddingProfiles.length
    ? write.embeddingProfiles
    : (Array.isArray(EMBEDDING_PREPARATION_CATALOG) && EMBEDDING_PREPARATION_CATALOG.length
        ? EMBEDDING_PREPARATION_CATALOG
        : buildFallbackEmbeddingCatalog());

  const familyOrder = [];
  const byFamily = new Map();
  for (const item of catalog) {
    const id = item.profile || item.id;
    if (typeof id !== "string" || !id) continue;
    const key = item.family || item.model || id;
    if (!byFamily.has(key)) {
      byFamily.set(key, {
        key,
        label: item.familyLabel || (key === "jina-v5-nano" ? "JinaAI v5 Text Nano"
          : key === "embeddinggemma-2" ? "EmbeddingGemma 2"
            : key === "jina-v3" ? "JinaAI v3 Multilingual"
              : key === "e5-multilingual" ? "E5 Multilingual Small" : key),
        description: item.description || "",
        license: item.license || "",
        requiresLicenseAck: item.requiresLicenseAck === true,
        recommended: item.recommended === true,
        sizeMb: safeInteger(item.sizeMb),
        profiles: [],
      });
      familyOrder.push(key);
    }
    const group = byFamily.get(key);
    if (item.recommended === true) group.recommended = true;
    if (item.requiresLicenseAck === true) group.requiresLicenseAck = true;
    if (!group.description && item.description) group.description = item.description;
    if (!group.license && item.license) group.license = item.license;
    group.profiles.push({
      id,
      label: item.label || id,
      dimensions: safeInteger(item.dimensions),
      recommended: item.recommended === true,
    });
  }

  const familyCards = familyOrder.map((key) => {
    const group = byFamily.get(key);
    const activeInGroup = group.profiles.find((p) => p.id === active);
    const defaultChoice = activeInGroup || group.profiles.find((p) => p.recommended) || group.profiles[0];
    const badges = [
      group.recommended ? renderBadge("recommended") : "",
      activeInGroup ? renderBadge("current", `${activeInGroup.dimensions}d active`) : "",
      group.license ? `<span class="badge badge-not_required">${escapeHtml(group.license)}</span>` : "",
      group.sizeMb ? `<span class="hint">~${group.sizeMb} MB</span>` : "",
    ].filter(Boolean).join(" ");
    const selectOptions = group.profiles.map((p) =>
      `<option value="${escapeHtml(p.id)}"${p.id === defaultChoice.id ? " selected" : ""}>${escapeHtml(p.dimensions ? `${p.dimensions} dimensions` : p.label)}${p.id === active ? " (current)" : ""}${p.recommended ? " · recommended" : ""}</option>`
    ).join("");
    const licenseCheckbox = group.requiresLicenseAck
      ? `<label class="license-check"><input type="checkbox" name="accept_license" value="yes" required> I acknowledge the ${escapeHtml(group.license || "CC-BY-NC-4.0")} non-commercial license.</label>`
      : "";
    return `<div class="family-group"><div class="family-header"><h3>${escapeHtml(group.label)}</h3><div class="chip-group">${badges}</div></div>`
      + (group.description ? `<p class="feature-purpose">${escapeHtml(group.description)}</p>` : "")
      + `${formStart(write, "embedding.profile", { className: "switch-form inline-form" })}`
      + `<label>Target width (${group.profiles.length} pinned)<select name="profile" aria-label="Target profile for ${escapeHtml(group.label)}">${selectOptions}</select></label>`
      + licenseCheckbox
      + `<button type="submit"${group.recommended ? ' class="btn-primary"' : ""}>Prepare</button></form></div>`;
  }).join("");

  return `<div class="notice"><strong>Choosing a target only prepares it.</strong> All ${catalog.length} pinned targets are verified against immutable SHA-256 hashes, and nothing in your memory changes until the migration below is run. Non-commercial JinaAI targets require explicit license acknowledgement.</div>
${familyCards}`;
}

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
    const completed = safeInteger(model.bytesCompleted, 0);
    const total = safeInteger(model.bytesTotal, 0);
    const pct = total > 0 ? Math.min(Math.floor((100 * completed) / total), 100) : 0;
    const bar = total > 0 ? `<progress aria-label="Download progress" value="${Math.min(completed, total)}" max="${total}">${pct}%</progress>` : "";
    return `lädt ${pct} % (${formatBytes(completed)} von ${formatBytes(total || 1)})${bar}`;
  }
  if (model.state === "validating") return "wird geprüft";
  if (model.state === "ready") return "bereit";
  if (model.state === "interrupted") return "unterbrochen";
  return "nicht geladen";
}

const DECISION_ROUTE_LABELS = { typesafe: "Jev (TypeSafe)", custom: "Eigener Provider", local: "Lokales Modell", off: "Aus (Zeitparser)", parser: "Aus (Zeitparser)" };
const DECISION_USE_LABELS = { reminder: "Erinnerungen", chunking: "Aufteilung beim Speichern", emotion: "Emotion", recallFilter: "Recall-Filter" };

function formatDecisionMs(ms) {
  return typeof ms === "number" && Number.isFinite(ms) ? `${Math.round(ms)} ms` : "—";
}

// Route, host, uses and the custom provider as plain data. A key shows only as
// set or not set; the address, key reference and acknowledgement are changed with
// operator.admin (CLI or the admin RPC), so this page only points there.
function renderDecisionStatus(decision, write) {
  const d = asObject(decision);
  if (!d.route) return "";
  const custom = asObject(d.custom);
  const stats = asObject(d.stats);
  const routeLabel = Object.hasOwn(DECISION_ROUTE_LABELS, d.route) ? DECISION_ROUTE_LABELS[d.route] : "—";
  const notices = [];
  if (d.external && d.host) {
    notices.push(`<p class="notice"><strong>${escapeHtml(egressNotice(String(d.host), "de"))}</strong> ${d.acknowledged ? "Bestätigt für diesen Host."
      : hasEgressBlockedUse(d.uses) ? "Noch nicht bestätigt: Nutzungen, die eine Bestätigung brauchen, ruhen, bis das ein Administrator bestätigt."
        : "Läuft wie bisher. Eine Bestätigung ist nur nötig, wenn ein ausdrücklich gesetztes Decision-Modell oder der Recall-Filter diesen Host nutzt."}</p>`);
  }
  if (custom.plainHttp) {
    notices.push('<p class="hint">Die Verbindung zum eigenen Provider ist unverschlüsselt (http). Das ist nur in privaten Netzen erlaubt.</p>');
  }
  if (custom.urlOk === false) {
    notices.push('<p class="hint">Die Adresse des eigenen Providers wird abgelehnt und nicht benutzt.</p>');
  }
  const useRows = Object.entries(DECISION_USE_LABELS).map(([use, label]) => {
    const view = asObject(asObject(d.uses)[use]);
    const measured = asObject(stats[`${view.route}:${use}`]);
    const text = view.available ? "möglich" : decisionReasonLabel(typeof view.reason === "string" ? view.reason : null, "de") || "—";
    const state = view.live === false ? `Vorschau: ${text}` : view.available ? "läuft" : text;
    const breaker = measured.breakerOpen ? "offen" : "zu";
    return `<tr><th scope="row">${escapeHtml(label)}</th><td>${safeText(state)}</td><td>${formatDecisionMs(view.estimateMs)}</td><td>${formatDecisionMs(view.timeoutMs)}</td><td>${breaker}</td></tr>`;
  }).join("");
  const customRows = custom.host
    ? `<p>Eigener Provider: ${safeText(custom.host)}${custom.model ? ` · Modell ${safeText(custom.model)}` : ""}${custom.timeoutMs ? ` · Zeitlimit ${formatDecisionMs(custom.timeoutMs)}` : ""} · Schlüssel ${asObject(custom.key).set ? "gesetzt" : "nicht gesetzt"}</p>`
    : "<p>Kein eigener Provider eingerichtet.</p>";
  const typesafe = asObject(d.typesafe);
  return `<div class="decision-status">
    <p>Aktive Route: <strong>${escapeHtml(routeLabel)}</strong>${d.host ? ` · Host ${safeText(d.host)}` : ""} · TypeSafe-Schlüssel ${typesafe.keySet ? "gesetzt" : "nicht gesetzt"}</p>
    ${customRows}${notices.join("")}
    <div class="table-wrap"><table><thead><tr><th scope="col">Nutzung</th><th scope="col">Status</th><th scope="col">Schätzung</th><th scope="col">Zeitlimit</th><th scope="col">Sperre</th></tr></thead><tbody>${useRows}</tbody></table></div>
    ${Object.values(asObject(d.uses)).some((view) => asObject(view).live === false) ? '<p class="hint">Vorschau: Diese Nutzung folgt dieser Einstellung noch nicht; die Zeile zeigt, was der Provider erlauben würde.</p>' : ""}
    ${write?.mode === "all" ? `<p>Adresse, Schlüsselverweis und Bestätigung ändern: <code>openclaw plur1bus decision set-custom --base-url … --model … --api-key-env … [--acknowledge-egress]</code> ${adminOnlyHint()}</p>` : ""}
  </div>`;
}

function renderReminderDecision(value, write) {
  if (!value) return "";
  const modeLabels = {
    auto: "Automatisch",
    jev: "Eigener Server",
    typesafe: "Jev (TypeSafe)",
    custom: "Eigener Server",
    local: "Lokales Modell",
    parser: "Zeitparser",
    off: "Aus (Zeitparser)",
  };
  const labels = (name) => (Object.hasOwn(modeLabels, name) ? modeLabels[name] : "—");
  const canWrite = value.writable === true && write.mode === "all";
  const models = asArray(value.models);
  const ready = models.filter((model) => model.state === "ready");
  const selected = ready.find((model) => model.id === value.selectedModel) ?? ready[0];
  const downloadBusy = models.some((model) => ACTIVE_MODEL_PREPARATION_STATES.has(model.state));
  const mode = value.mode === "jev" && !value.customConfigured ? "typesafe" : value.mode;
  const customReady = asObject(asObject(value.decision).custom).urlOk === true && mode !== "jev";
  const options = ["auto", "typesafe", "local", "parser", ...(mode === "jev" ? ["jev"] : []), ...(customReady ? ["custom"] : [])].map((choice) =>
    `<option value="${choice}"${choice === mode ? " selected" : ""}${choice === "local" && !selected ? " disabled" : ""}>${choice === "custom" ? "Eigener Provider" : labels(choice)}</option>`).join("");
  const modelOptions = (ready.length ? ready : models).map((model) =>
    `<option value="${safeText(model.id)}"${model.id === (selected?.id ?? value.selectedModel) ? " selected" : ""}>${safeText(model.label)}</option>`).join("");
  const threadsVal = safeInteger(value.threads);
  const selection = canWrite
    ? `${formStart(write, "reminderDecision.switch", { className: "switch-form decision-form" })}
    <label>Erkennung <select name="choice">${options}</select></label>
    <label>Lokales Modell <select name="model"${selected ? "" : " disabled"}>${modelOptions}</select></label>
    <label>CPU-Threads <input name="threads" type="number" min="1" max="1024" value="${threadsVal !== null ? threadsVal : ""}"></label>
    <button type="submit" class="btn-primary">Übernehmen</button></form>`
    : "";
  const rows = models.map((model) => {
    const id = safeText(model.id);
    const status = renderDecisionModelStatus(model);
    const license = typeof model.licenseUrl === "string" && model.licenseUrl.startsWith("https://huggingface.co/")
      ? `<a href="${escapeHtml(model.licenseUrl)}" target="_blank" rel="noopener noreferrer">${safeText(model.license)}</a>`
      : safeText(model.license);
    const acknowledge = model.requiresLicense && !model.acceptedAt
      ? '<label class="license-check"><input type="checkbox" name="accept_license" value="yes" required> Ich akzeptiere die LFM Open License v1.0.</label>'
      : "";
    const downloadable = canWrite && value.supported && !downloadBusy && model.state !== "ready";
    const removable = canWrite && value.supported && model.state !== "missing";
    const restartable = canWrite && value.supported && model.runtimeState === "failed";
    const modelField = `<input type="hidden" name="model" value="${id}">`;
    return `<tr><th scope="row">${safeText(model.label)}${model.id === "d1-2b" ? " (empfohlen)" : ""}</th>
      <td>${formatBytes(model.size)}</td><td>ca. ${safeText(model.seconds)} s je Nachricht, ggf. weitere ${safeText(model.timeSeconds)} s für den Termin</td>
      <td>${license}${model.requiresLicense ? " · Kommerzielle Nutzung nur unter 10 Mio. USD Jahresumsatz." : ""}</td>
      <td>${status}</td><td><div class="decision-actions">${downloadable ? `${formStart(write, "reminderDecision.download")}${modelField}${acknowledge}
        <button type="submit" class="btn-primary">${model.state === "interrupted" ? "Fortsetzen" : "Herunterladen"}</button></form>` : ""}
        ${restartable ? `${formStart(write, "reminderDecision.restart")}<button type="submit">Neu starten</button></form>` : ""}
        ${removable ? `${formStart(write, "reminderDecision.remove", { confirm: value.mode === "local" && model.id === value.selectedModel
          ? "Dieses lokale Modell wirklich entfernen? Die Erkennung steht danach auf Automatisch und kann den Decision-Provider nutzen."
          : "Dieses lokale Modell wirklich entfernen?" })}${modelField}<button type="submit" class="btn-danger">Entfernen</button></form>` : ""}</div></td></tr>`;
  }).join("");
  return `<section class="panel" id="reminder-decision" aria-labelledby="reminder-decision-title" data-tab="skills">
<div class="section-heading"><div><div class="title-with-tip"><h2 id="reminder-decision-title">Decision-Modell</h2>${renderHelpTip("Decision-Modell", "Legt fest, welches Modell Entscheidungen trifft: Erinnerungen erkennen, Nachrichten beim Speichern aufteilen, Emotionen einschätzen. Möglich sind ein lokales Sprachmodell, Jev (TypeSafe), ein eigener Provider oder der schnelle Zeitparser.", "Die Auswahl gilt sofort in der laufenden Generation. Adresse, Schlüsselverweis und Bestätigung ändert nur ein Administrator.")}</div>
<p>Auswahl: ${labels(mode)} · ${value.enabled ? "Aktiv: " + labels(value.route) : "Automatische Erfassung ausgeschaltet"}${value.typesafeAvailable ? "" : " · Kein TypeSafe-Schlüssel verfügbar"}</p></div>${renderBadge(value.enabled ? "enabled" : "disabled")}</div>
    ${!value.supported ? '<p>Diese Plattform wird für die Modellverwaltung nicht unterstützt. Ein eigener Provider ist über <code>decisionModel.custom.baseUrl</code> möglich.</p>' : ""}
    ${selection}
    ${renderDecisionStatus(value.decision, write)}
    <div class="table-wrap"><table><thead><tr><th scope="col">Modell</th><th scope="col">Download</th><th scope="col">Laufzeit (gemessen mit 6 Threads)</th><th scope="col">Lizenz</th><th scope="col">Status</th><th scope="col">Aktionen</th></tr></thead><tbody>${rows}</tbody></table></div>
  </section>`;
}

/** Read-only card of the shared inference instance; absent without a `localInference` block (the projection has no key then). */
function renderInstanceCardSsr(value, write) {
  const instance = asObject(value);
  if (!value || !Object.keys(instance).length) return "";
  const modes = { off: "aus", auto: "automatisch", gpu: "GPU-Host", local: "lokal" };
  const uses = asObject(instance.uses);
  const chosen = asObject(instance.chosen);
  // imageDescription has a row only once it is configured, so the card stays as before without it.
  const useRows = [["decision", "Entscheidungen"], ["embeddingTarget", "Embedding-Ziel"], ["mediaEmbedding", "Medien-Embedding"],
    ...(uses.imageDescription !== undefined ? [["imageDescription", "Bildbeschreibung"]] : [])].map(([id, label]) =>
    `<tr><th scope="row">${label}</th><td>${safeText(modes[uses[id]] ?? uses[id])}</td><td>${safeText(chosen[id] ?? "—")}</td></tr>`).join("");
  const endpoints = asArray(instance.endpoints).map((endpoint) => {
    const e = asObject(endpoint);
    const caps = asObject(e.capabilities);
    const chips = Object.keys(caps).length ? [caps.chat ? "Chat" : "", caps.systemone ? "System One" : "",
      caps.embeddings ? `Embeddings${caps.dimensions ? ` ${safeText(caps.dimensions)}` : ""} (${safeText(caps.verified)})` : "",
      caps.vision === "yes" ? "Bild (erkannt, noch nicht genutzt)" : "", caps.audio === "yes" ? "Audio (erkannt, noch nicht genutzt)" : ""].filter(Boolean).join(", ") || "keine" : "noch nicht geprüft";
    return `<tr><td>${safeText(e.priority)}</td><th scope="row">${safeText(e.label || e.id)}</th><td>${safeText(e.host)}</td><td>${safeText(instanceStateLabel(e.state, "de"))}${e.blocked ? ` (${safeText(e.blocked)})` : ""}</td><td>${Number.isFinite(e.latencyMs) ? `${safeInteger(e.latencyMs, 0)} ms` : "—"}</td><td>${e.acknowledged ? "bestätigt" : "nicht bestätigt"}</td><td>${escapeHtml(chips)}</td></tr>`;
  }).join("");
  const local = asArray(instance.local).map((slot) => {
    const l = asObject(slot);
    return `<tr><th scope="row">${l.slot === "chat" ? "Chat" : l.slot === "media" ? "Medien" : l.slot === "vision" ? "Bildbeschreibung" : "Embedding"}</th><td>${safeText(l.model || "—")}</td><td>${safeText(l.files)}</td><td>${safeText(instanceProcessLabel(l.process, "de"))}</td><td>${l.run ? "läuft" : "gestoppt"}</td></tr>`;
  }).join("");
  return `<section class="panel" id="local-instance" aria-labelledby="local-instance-title" data-tab="embeddings" data-instance-card="true">
<div class="section-heading"><div><h2 id="local-instance-title">Lokale Instanz</h2><p>Gemeinsame Inferenz-Instanz für Entscheidungen und das Embedding-Ziel: externe GPU-Hosts nach Priorität, dazu ein optionaler lokaler Rückfall. Jeder Endpunkt braucht die Bestätigung, dass Erinnerungstexte an seinen Host gehen.</p></div>${renderBadge(instance.valid === false ? "invalid" : "current")}</div>
<div class="table-wrap"><table><thead><tr><th scope="col">Zweck</th><th scope="col">Modus</th><th scope="col">Gewählter Endpunkt</th></tr></thead><tbody>${useRows}</tbody></table></div>
${endpoints ? `<div class="table-wrap"><table><thead><tr><th scope="col">Priorität</th><th scope="col">Endpunkt</th><th scope="col">Host</th><th scope="col">Zustand</th><th scope="col">Latenz</th><th scope="col">Datenweitergabe</th><th scope="col">Fähigkeiten</th></tr></thead><tbody>${endpoints}</tbody></table></div>` : "<p>Noch kein externer Endpunkt eingerichtet.</p>"}
${local ? `<h3>Lokaler Rückfall</h3><div class="table-wrap"><table><thead><tr><th scope="col">Platz</th><th scope="col">Modell</th><th scope="col">Dateien</th><th scope="col">Prozess</th><th scope="col">Soll</th></tr></thead><tbody>${local}</tbody></table></div>` : ""}
<p class="hint">Instanz-Ziele für das Re-Embedding erscheinen in der Embedding-Karte. ${write?.mode === "all" ? "Ändern geht in der nativen Control UI mit operator.admin oder mit <code>openclaw plur1bus instance …</code>." : "Dieser Reiter ist nur lesend; geändert wird mit <code>openclaw plur1bus instance …</code>."}</p>
</section>`;
}

/** German names of the known shadow counters; the app card uses the same words (`mediaShadow_*` in the app catalog). Unknown names stay as they are. */
const MEDIA_SHADOW_LABELS_DE = Object.freeze({
  wouldQueue: "würde einreihen", queued: "eingereiht", duplicate: "doppelt", skippedQueueFull: "übersprungen (Warteschlange voll)",
  enqueueFailed: "Einreihen fehlgeschlagen", mediaPresent: "Medium vorhanden", skippedKind: "übersprungen (Art)", pathPresent: "Pfad vorhanden",
  timestampReadable: "Zeit lesbar", skippedForeignTurn: "übersprungen (fremder Turn)", skippedForeignSession: "übersprungen (fremde Sitzung)",
  skippedChatKind: "übersprungen (Chat-Art)", skippedModality: "übersprungen (Modalität aus)", skippedNoTimestamp: "übersprungen (ohne Zeit)",
  skippedBeforeSince: "übersprungen (vor Startzeit)", skippedNoProvedUser: "übersprungen (Nutzer nicht belegt)", statOk: "Datei geprüft",
  skippedRefNoAccount: "übersprungen (kein Konto)", refPresent: "Verweis vorhanden", skippedNoPath: "übersprungen (ohne Pfad)",
  skippedTooLarge: "übersprungen (zu groß)", skippedTooLong: "übersprungen (zu lang)", skippedTooManyPixels: "übersprungen (zu viele Pixel)",
});

/** German state names of the media re-embedding (same words as the app card). */
const MEDIA_REEMBED_STATES_DE = Object.freeze({
  planned: "geplant", confirmed: "bestätigt", running: "läuft", validating: "wird geprüft", ready_to_switch: "bereit zum Umschalten", switching: "schaltet um",
  completed: "umgeschaltet", rollback_planned: "Rückweg geplant", rolling_back: "rollt zurück", rolled_back: "zurückgerollt", cancelled: "abgebrochen", failed: "fehlgeschlagen",
});

/** Names of the operating limits as the app card shows them (`mediaLimShort_*`); unknown names stay as they are. */
const MEDIA_LIMIT_LABELS_DE = Object.freeze({
  maxFileBytes: "Dateigröße", maxAudioSeconds: "Audiolänge", maxImagePixels: "Bildgröße", maxBlobBytes: "gespeicherte Kopie", maxStoreBytes: "Medienspeicher",
});

/** Read-only card of the media space; absent without a `mediaSpace` block (the projection has no key then). Counters and states only. */
function renderMediaCardSsr(value, write) {
  const media = asObject(value);
  if (!value || !Object.keys(media).length) return "";
  const hint = `<p class="hint">Ändern geht in der PLUR1BUS-App mit operator.admin oder mit <code>openclaw plur1bus media …</code>; diese Seite hat dafür keine Schaltflächen.</p>`;
  const head = (body) => `<section class="panel" id="media-space" aria-labelledby="media-space-title" data-tab="embeddings" data-media-card="true">
<div class="section-heading"><div><h2 id="media-space-title">Medienraum</h2><p>Bilder und Sprachnachrichten als Erinnerungen. Diese Karte zeigt nur Zustände und Zähler, nie Inhalte.</p></div>${renderBadge(media.invalid === true ? "invalid" : media.enabled === true ? "current" : "disabled", media.invalid === true ? "ungültig" : media.enabled === true ? "aktiv" : "aus")}</div>
${body}
</section>`;
  if (media.invalid === true) return head(`<p>Der Konfigurationsblock <code>mediaSpace</code> ist ungültig; Details stehen im Gateway-Log.</p>${hint}`);
  const yes = (flag) => (flag === true ? "an" : "aus");
  const modes = { off: "aus", shadow: "Shadow (zählt nur, speichert nichts)", on: "an (Aufnahme scharf)" };
  const mods = asObject(media.modalities);
  const kinds = asObject(media.chatKinds);
  const modal = [mods.image ? "Bild" : "", mods.audio ? "Audio" : ""].filter(Boolean).join(", ") || "keine";
  const chats = [kinds.direct ? "Direkt" : "", kinds.group ? "Gruppe" : ""].filter(Boolean).join(", ") || "keine";
  const recallModes = { off: "aus", shadow: "Shadow (nur Protokoll)", on: "an" };
  // Days with unit; null means unlimited, anything else unknown stays a dash (same words as the app card).
  const days = (n) => (Number.isSafeInteger(n) && n > 0 ? `${n} Tage` : n === null ? "unbegrenzt" : "—");
  const missing = asArray(media.limitsMissing).filter((k) => typeof k === "string").slice(0, 8);
  const rows = [
    ["Aufnahme", modes[media.mode] ?? "aus"],
    ["Modalitäten", modal],
    ["Chat-Arten", chats],
    ["Bildbeschreibung", yes(asObject(media.describe).enabled)],
    ["ffmpeg", yes(asObject(media.ffmpeg).enabled)],
    ["Recall", recallModes[asObject(media.recall).mode] ?? "—"],
    ["Aufbewahrung", `Medien ${days(asObject(media.storage).retentionDays)}; Archiv ${days(asObject(media.storage).archiveRetentionDays)}`],
    ["Fehlende Betriebsgrenzen", missing.length ? missing.map((k) => (Object.hasOwn(MEDIA_LIMIT_LABELS_DE, k) ? MEDIA_LIMIT_LABELS_DE[k] : safeText(k))).join(", ") : "keine"],
    // Re-embedding of the media room (B1-13b): one read line, states and numbers only; the buttons live in the app card.
    ...(media.reembed && typeof media.reembed === "object" ? [["Re-Embedding", (() => {
      const re = asObject(media.reembed);
      const rows = asObject(re.rows);
      if (typeof re.error === "string" && re.error) return `Status nicht lesbar (${safeText(re.error)})`;
      return `${safeText(Object.hasOwn(MEDIA_REEMBED_STATES_DE, re.state) ? MEDIA_REEMBED_STATES_DE[re.state] : (re.state ?? "keine Migration"))}; Neustart nötig: ${re.restartRequired === true ? "ja" : "nein"}; Zeilen ${safeInteger(rows.migratable, 0)} von ${safeInteger(rows.total, 0)}; zurückgeblieben ${safeInteger(re.stranded, 0)}`;
    })()]] : []),
    // Profile of the media room: ids are code-shaped (the server drops anything else); a hint when the register and the setting disagree.
    ...(media.reembed && typeof media.reembed === "object" && media.reembed.profile && typeof media.reembed.profile === "object"
      && (typeof media.reembed.profile.activeId === "string" || typeof media.reembed.profile.configuredId === "string") ? [["Profil", (() => {
      const p = media.reembed.profile;
      const id = (v) => (typeof v === "string" && /^[a-z][a-z0-9._-]{0,47}$/.test(v) ? v : "—");
      return `aktiv ${id(p.activeId)}, konfiguriert ${id(p.configuredId)}${p.activeMissing === true ? "; aktives Profil fehlt" : p.mismatch === true ? "; weicht von der Einstellung ab" : ""}`;
    })()]] : []),
  ].map(([k, v]) => `<tr><th scope="row">${k}</th><td>${escapeHtml(v)}</td></tr>`).join("");
  const worker = media.worker && typeof media.worker === "object" ? asObject(media.worker) : null;
  const c = asObject(worker?.counters);
  const num = (n) => safeInteger(n, 0);
  const workerRows = worker
    ? `<tr><th scope="row">Verarbeitung</th><td>${worker.running ? "läuft" : "gestoppt"}</td></tr>`
      + `<tr><th scope="row">Eingebettet / abgelehnt / zurückgestellt</th><td>${num(c.embedded)} / ${num(c.rejected)} / ${num(c.deferred)}</td></tr>`
      + `<tr><th scope="row">Blob fehlt / fehlgeschlagen / verworfen</th><td>${num(c.blobMissing)} / ${num(c.failed)} / ${num(c.dropped)}</td></tr>`
    : `<tr><th scope="row">Verarbeitung</th><td>nicht aktiv</td></tr>`;
  const waiting = worker ? asArray(worker.agents).map((a) => {
    const agent = asObject(a);
    return `<tr><th scope="row">${safeText(agent.agentId)}</th><td>${num(agent.queued)}</td><td>${num(agent.describeQueued)}</td></tr>`;
  }).join("") : "";
  const shadow = Object.entries(asObject(media.shadow)).filter(([, n]) => Number.isSafeInteger(n)).slice(0, 24)
    .map(([k, n]) => `<tr><th scope="row">${Object.hasOwn(MEDIA_SHADOW_LABELS_DE, k) ? escapeHtml(MEDIA_SHADOW_LABELS_DE[k]) : safeText(k)}</th><td>${num(n)}</td></tr>`).join("");
  // Same words as the app card: a stored canary or not.
  const verified = (v) => (v === "canary" ? "gespeichert" : "nicht gespeichert");
  const endpoints = asArray(media.endpoints).map((e) => {
    const ep = asObject(e);
    const emb = ep.embedding ? asObject(ep.embedding) : null;
    const desc = ep.description ? asObject(ep.description) : null;
    const embCell = emb ? `${emb.egress ? "bestätigt" : "nicht bestätigt"}${emb.enabled ? "" : " (aus)"}` : "—";
    const canary = emb ? [["Bild", asObject(emb.canary).image], ["Audio", asObject(emb.canary).audio]].filter(([, v]) => v).map(([n, v]) => `${n}: ${verified(v)}`).join("; ") || "noch nicht geprüft" : "—";
    const descCell = desc ? `${desc.egress ? "bestätigt" : "nicht bestätigt"}${desc.enabled ? "" : " (aus)"}` : "—";
    return `<tr><th scope="row">${safeText(ep.id)}</th><td>${embCell}</td><td>${descCell}</td><td>${escapeHtml(canary)}</td></tr>`;
  }).join("");
  // Sub-headings carry `media-sub` (space above them) and the tables sit in a wrapper that scrolls instead of clipping on narrow screens.
  return head(`<div class="table-wrap media-table"><table><thead><tr><th scope="col">Einstellung</th><th scope="col">Wert</th></tr></thead><tbody>${rows}${workerRows}</tbody></table></div>
${waiting ? `<h3 class="media-sub">Wartende Aufträge je Agent</h3><div class="table-wrap media-table"><table><thead><tr><th scope="col">Agent</th><th scope="col">Erfassung</th><th scope="col">Beschreibung</th></tr></thead><tbody>${waiting}</tbody></table></div>` : ""}
${shadow ? `<h3 class="media-sub">Shadow-Zähler</h3><div class="table-wrap media-table"><table><thead><tr><th scope="col">Zähler</th><th scope="col">Anzahl</th></tr></thead><tbody>${shadow}</tbody></table></div>` : ""}
${endpoints ? `<h3 class="media-sub">Endpunkte mit Medienblock</h3><div class="table-wrap media-table"><table><thead><tr><th scope="col">Endpunkt</th><th scope="col">Egress Embedding</th><th scope="col">Egress Beschreibung</th><th scope="col">Canary</th></tr></thead><tbody>${endpoints}</tbody></table></div>` : ""}
${hint}`);
}

function renderModelPreparation(value, write = writeContext(null), pending = null) {
  const preparation = asObject(value);
  const mark = pending ? pendingMark(pending, "embedding.profile") : "";
  const prepTip = renderHelpTip("Model Preparation", "Downloads and SHA-256 validates pinned local embedding weights and Matryoshka widths into cache without altering your active memories.", "Safe preparation stage — does not modify LanceDB until you switch in Re-Embedding Workflow.");
  if (!preparation.state) {
    return `<section class="panel" aria-labelledby="model-preparation-title" data-tab="embeddings"><div class="section-heading"><div><div class="title-with-tip"><h2 id="model-preparation-title">Model Preparation${mark}</h2>${prepTip}</div><p>Select a pinned model/dimension profile in OpenClaw Config to download and validate it without changing the active vector space.</p></div>${renderBadge("not_configured")}</div><div class="notice"><strong>Safe default:</strong> no model is downloaded until a preparation profile is selected. <a href="/config">Choose a profile in OpenClaw Config</a>.</div>${renderEmbeddingProfileSwitch(write, preparation)}</section>`;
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
    ? `<div class="notice${preparation.state === "ready" ? "" : " notice-danger"}"><strong>Preparation diagnostic:</strong> <code>${safeText(preparation.errorCode)}</code>. The active model and existing memories were not changed.</div>`
    : "";
  return `<section class="panel" aria-labelledby="model-preparation-title" data-tab="embeddings">
<div class="section-heading"><div><div class="title-with-tip"><h2 id="model-preparation-title">Model Preparation${mark}</h2>${prepTip}</div><p>The selected local model is downloaded and hash-validated automatically. Model preparation cannot mutate LanceDB or activate a different dimension.</p></div>${renderBadge(preparation.state)}</div>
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
  // Every step is an operator.admin action; this page has no admin scope.
  return `<p>${adminOnlyHint()}</p>`;
}

function renderEmbeddingCardSsr(status, write) {
  const reemb = write.reembedding;
  if (!reemb) return "";
  const embedding = asObject(asObject(status.providers).embedding);
  const migration = asObject(asObject(status.reembeddingWorkflow).migration);
  const fingerprint = typeof embedding.fingerprint === "string" ? (/([a-f0-9]{64})$/.exec(embedding.fingerprint)?.[1] || "").slice(0, 12) : "";
  const progress = asObject(reemb.progress);
  const estimate = asObject(reemb.estimate);
  const totals = asObject(estimate.totals);
  const price = asObject(estimate.price);
  const priceText = price.known === true ? (price.amount === 0 ? "none (local)" : `${safeText(price.currency)} ${safeText(price.amount)}`) : "unknown";
  const progressBlock = reemb.progress
    ? `<div class="migration-progress" data-reembedding-progress="true"><div class="progress-heading"><strong>Copy progress</strong><span>${safeText(progress.phase)}${progress.paused === true ? " (paused)" : ""}${Number.isFinite(progress.percent) ? `, ${Math.round(progress.percent)}%` : ""}</span></div>${Number(progress.rowsTotal) > 0 ? `<progress aria-label="Re-embedding copy progress" value="${Math.min(safeInteger(progress.rowsDone, 0), safeInteger(progress.rowsTotal, 0))}" max="${safeInteger(progress.rowsTotal, 0)}"></progress>` : ""}<p>${safeInteger(progress.rowsDone, 0)} of ${safeInteger(progress.rowsTotal, 0)} rows${Number.isFinite(progress.rowsPerSec) && progress.rowsPerSec > 0 ? `, ${Math.round(progress.rowsPerSec * 10) / 10} rows/s` : ""}${Number.isFinite(progress.etaMs) && progress.etaMs > 0 ? `, about ${Math.round(progress.etaMs / 60000)} min left` : ""}.</p></div>`
    : "";
  const estimateBlock = reemb.estimate
    ? `<dl class="migration-details" data-reembedding-estimate="true"><dt>Estimate for</dt><dd>${safeText(asObject(estimate.target).model)} (${safeText(asObject(estimate.target).dimensions)}d)</dd><dt>Memories</dt><dd>${safeInteger(totals.rows, 0)}</dd><dt>Tokens (about)</dt><dd>${safeInteger(totals.tokens, 0)}</dd><dt>Price (about)</dt><dd>${priceText}</dd><dt>Disk needed / free</dt><dd>${formatBytes(totals.requiredFreeBytes)} / ${formatBytes(totals.freeBytes)}</dd></dl>`
    : "";
  const neo = asObject(reemb.neo);
  const neoBlock = reemb.neo
    ? `<dl class="migration-details" data-reembedding-neo="true"><dt>Neo vectors</dt><dd>${safeText(neo.state)}${neo.adopted === true ? " (in use in the new space)" : ""}</dd>${Number(neo.rowsTotal) > 0 ? `<dt>Neo progress</dt><dd>${safeInteger(neo.rowsDone, 0)} of ${safeInteger(neo.rowsTotal, 0)}${Number.isFinite(neo.percent) ? `, ${Math.round(neo.percent)}%` : ""}</dd>` : ""}</dl>`
    : "";
  const cleanup = asObject(reemb.cleanup);
  const cleanupBlock = reemb.cleanup
    ? `<dl class="migration-details" data-reembedding-cleanup="true"><dt>Last cleanup</dt><dd>${cleanup.dryRun === false ? "applied" : "dry run"}</dd><dt>${cleanup.dryRun === false ? "Removed" : "Would be removed"}</dt><dd>${safeInteger(cleanup.dryRun === false ? cleanup.removedCount : cleanup.candidateCount, 0)}</dd></dl>`
    : "";
  return `<section class="panel" aria-labelledby="embedding-card-title" data-tab="embeddings" data-reembedding-card="true">
<div class="section-heading"><div><h2 id="embedding-card-title">Embedding</h2><p>The active embedding and the state of a re-embedding copy. Changing the target, starting, pausing, cancelling, the Neo vector step, catching up, cleaning up, switching and rolling back run in the native Control UI with an operator.admin session, or with the CLI <code>plur1bus-reembedding</code>.</p></div>${renderBadge(migration.state || "current")}</div>
<dl class="migration-details" data-reembedding-identity="true"><dt>Provider</dt><dd><code>${safeText(embedding.provider)}</code></dd><dt>Model</dt><dd>${safeText(embedding.model)}</dd><dt>Dimensions</dt><dd>${safeText(embedding.dimensions)}</dd><dt>Fingerprint</dt><dd><code>${escapeHtml(fingerprint || "unknown")}</code></dd></dl>
${estimateBlock}${progressBlock}${neoBlock}${cleanupBlock}<p>${adminOnlyHint()}</p>
</section>`;
}

function renderReembeddingWorkflow(value, write = writeContext(null), preparation = null) {
  const workflow = asObject(value);
  const migration = asObject(workflow.migration);
  const refreshSeconds = activeReembeddingRefreshSeconds(workflow);
  const steps = asArray(workflow.steps)
    .filter((entry) => asObject(entry))
    .map((entry) => `<li class="workflow-step"><span>${safeText(entry.label)}</span>${renderBadge(entry.state)}</li>`)
    .join("");
  const failureCode = typeof migration.failureCode === "string" && migration.failureCode ? migration.failureCode : "";
  const failureBanner = failureCode
    ? `<div class="notice notice-danger"><strong>Migration failure diagnostic:</strong> <code>${escapeHtml(failureCode)}</code>. Your active memory generation remains untouched.</div>`
    : "";
  const migrationDetails = migration.id
    ? `<dl class="migration-details"><dt>Migration</dt><dd><code>${safeText(migration.id)}</code></dd><dt>State</dt><dd>${renderBadge(migration.state)}</dd><dt>Progress</dt><dd>${safeInteger(migration.processed, 0)} / ${safeInteger(migration.total, 0)} cards</dd><dt>Target dimensions</dt><dd>${safeText(migration.targetDimensions)}</dd><dt>Target fingerprint</dt><dd><code>${safeText(migration.targetFingerprint)}</code></dd><dt>Estimate</dt><dd>${formatBytes(migration.estimatedBytes)}</dd><dt>Checkpoint bytes</dt><dd>${formatBytes(migration.checkpointBytes)}</dd>${failureCode ? `<dt>Failure code</dt><dd><code>${escapeHtml(failureCode)}</code></dd>` : ""}</dl>`
    : '<p class="empty">No active re-embedding migration.</p>';
  return `<section class="panel" aria-labelledby="reembedding-workflow-title" data-tab="embeddings">
<div class="section-heading"><div><div class="title-with-tip"><h2 id="reembedding-workflow-title">Re-Embedding Workflow</h2>${renderHelpTip("Re-Embedding Workflow", "Copy-on-write vector migration pipeline: Dry run estimates space, Copy re-embeds into an isolated generation, Switch swaps recall cleanly while preserving rollback.", "Dry run copies nothing; active memories remain untouched until explicit Switch.")}</div><p>Dry run, estimate, target validation, checkpointed copy, controlled switch, and rollback planning.</p></div>${renderBadge(workflow.mutationSurface)}</div>
<div class="notice"><strong>No silent dimension change.</strong> A target fingerprint must pass the confirmed operator-admin workflow before a runtime switch.</div>
<ol class="workflow">${steps || '<li class="workflow-step">Workflow status is not available.</li>'}</ol>${failureBanner}${migrationDetails}${renderMigrationProgress(migration)}${refreshSeconds ? `<p class="refresh-status" role="status">Auto-refresh is active while the migration runs (every ${refreshSeconds} seconds). <a href="${CONTROL_UI_PATH}">Refresh now</a>.</p>` : ""}
${renderReembeddingSwitch(write, workflow, preparation)}
<p>${write.embedding
      ? "The confirmation token that binds each step stays inside the Gateway; the steps themselves run in the native Control UI with an operator.admin session."
      : "Use the authenticated PLUR1BUS re-embedding Gateway/session action or CLI for mutations; this tab remains read-only."}</p>
</section>`;
}

function renderNavigation(status, write, view) {
  const hasMatrix = asArray(asObject(status.featureModels).agents).length > 0;
  const hasTemperaments = asArray(asObject(status.temperaments).agents).length > 0;
  const hasExperience = asArray(asObject(status.experience).scopes).length > 0;
  const hasChat = asArray(asObject(status.chatModels).agents).length > 0;
  const hasCompaction = asArray(asObject(status.compactionModels).agents).length > 0;
  const hasSubagents = asArray(asObject(status.subagentModels).workspaces).some((w) => asArray(asObject(w).agents).length > 0);
  const hasReminders = Boolean(status.reminderDecision);
  const pendingSkills = Number(asObject(asObject(status.skillWorkshop).counts).pending) || 0;

  const links = JUMP_TARGETS.filter(([id]) => (
    (hasMatrix || id !== "llm-tasks-title")
    && (hasTemperaments || id !== "temperament-title")
    && (hasExperience || id !== "experience-title")
    && (hasChat || id !== "chat-models-title")
    && (hasCompaction || id !== "compaction-models-title")
    && (hasSubagents || id !== "subagent-models-title")
    && (hasReminders || id !== "reminder-decision-title")
  )).map(([id, label]) => `<a href="#${id}">${escapeHtml(label)}</a>`).join("");

  const activeTab = view.tab || "all";
  const tabsBar = write.mode !== "off"
    ? `<div class="workspace-tabs" role="tablist" aria-label="Workspace views">`
      + WORKSPACE_TABS.map(([id, label, icon]) => {
        const badge = id === "skills" && pendingSkills > 0 ? `<span class="ws-tab-count">${pendingSkills}</span>` : "";
        return `<button type="button" role="tab" class="ws-tab${activeTab === id ? " is-active" : ""}" aria-selected="${activeTab === id ? "true" : "false"}" data-tab-btn="${id}">${renderIcon(icon, 14)}<span>${escapeHtml(label)}</span>${badge}</button>`;
      }).join("")
      + `</div>`
    : "";

  return `<div class="nav-sticky">${tabsBar}<nav class="jump" aria-label="Sections">${links}</nav></div>`;
}

function renderCommandPalette(write) {
  if (write.mode === "off" || !write.nonce) return "";
  return `<div class="toast-host" id="plur1bus-toast-host" aria-live="polite"></div>
<div class="cmdk-backdrop" id="plur1bus-cmdk" role="dialog" aria-modal="true" aria-label="Quick jump">
  <div class="cmdk-dialog">
    <div class="cmdk-header">${renderIcon("search", 15)}<input type="search" id="plur1bus-cmdk-input" placeholder="Jump to section, feature, or setting…" autocomplete="off"><span class="kbd">Esc</span></div>
    <ul class="cmdk-list" id="plur1bus-cmdk-list"></ul>
  </div>
</div>`;
}

function renderLiveRefreshControl(write, refreshSeconds) {
  if (write.mode === "off" || !write.nonce) return "";
  const defaultActive = Boolean(refreshSeconds && refreshSeconds > 0);
  return `<div class="live-bar" id="plur1bus-live-bar">`
    + `<span class="live-dot${defaultActive ? "" : " is-paused"}" id="plur1bus-live-dot" aria-hidden="true"></span>`
    + `<select id="plur1bus-refresh-select" aria-label="Auto-refresh interval">`
    + `<option value="auto" selected>Auto</option>`
    + `<option value="5">5s</option>`
    + `<option value="15">15s</option>`
    + `<option value="30">30s</option>`
    + `<option value="off">Off</option>`
    + `</select>`
    + `<span class="live-elapsed" id="plur1bus-live-elapsed">Updated just now</span>`
    + renderHelpTip("Live Auto-Refresh", "Controls automatic dashboard refresh cadence. Auto refreshes every 5s while downloads, re-embedding, or compaction are active.", "Automatically pauses while you edit any field or when the tab is hidden.")
    + `</div>`;
}

function renderOverviewBento(status, pending, write) {
  return `<section class="panel viz-bento" aria-labelledby="overview-visuals-title" data-tab="overview">
<h2 id="overview-visuals-title" class="sr-only-select">Visual Analytics</h2>
${renderSsrPipelineSvg(status, pending)}
<div class="viz-bento-row">
${renderSsrFeatureDonutSvg(status.featureCards, pending, write)}
${renderSsrPartitionChartSvg(status.memoryHealth, status.operations)}
</div>
</section>`;
}

/**
 * Render the complete schema-v2 PLUR1BUS SSR Control UI HTML document.
 */
export function renderProjection(projection, nowMs = Date.now(), rawWrite = null, view = {}, renderScript = null) {
  const status = asObject(projection);
  const write = writeContext(rawWrite);
  const pending = pendingContext(status, nowMs);
  const refreshSeconds = dashboardRefreshSeconds(status, write);
  const metaRefresh = write.mode === "off" && refreshSeconds
    ? `<meta http-equiv="refresh" content="${refreshSeconds}">`
    : "";
  const lang = status.language === "de" ? "de" : "en";
  const liveBar = renderLiveRefreshControl(write, refreshSeconds);
  const cmdkTrigger = write.mode !== "off" && write.nonce
    ? `<button type="button" class="cmdk-trigger" id="plur1bus-cmdk-open">${renderIcon("search", 13)}<span>Quick jump</span><span class="kbd">⌘K</span></button>`
    : "";
  const scriptHtml = typeof renderScript === "function"
    ? renderScript(write, { autoRefreshSeconds: refreshSeconds || 0, controlPath: CONTROL_UI_PATH })
    : "";

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${metaRefresh}
<title>PLUR1BUS operator dashboard</title>
<style>
${renderDashboardStyles()}
</style>
</head>
<body>
<main>
<header class="hero"><div class="hero-title"><h1><span class="brand-mark">${renderIcon("database", 19)}</span>PLUR1BUS</h1><p>Operator dashboard for isolated, long-term memory.</p></div><div class="hero-actions">${liveBar}${cmdkTrigger}${renderBadge(status.schemaVersion === 2 ? "ready" : "unavailable")}</div></header>
${renderKpiStrip(status, pending, nowMs)}
${renderNavigation(status, write, view)}
${renderResultBanner(write)}
${renderPendingNotice(pending, nowMs)}
<section class="notice">${write.mode === "off"
      ? '<strong>Read-only control tab.</strong> The published OpenClaw tab grants only read scope. Use <a href="/config">OpenClaw Config</a>, <a href="/secrets">OpenClaw Secrets</a>, and the typed authenticated PLUR1BUS actions for changes.'
      : `<strong>Switching is enabled on this tab.</strong> <code>controlUi.writeActions</code> is set to <code>${escapeHtml(write.mode)}</code>, so this page can change the running configuration. ${write.mode === "all" ? "The Capture card also manages the Jev key. " : ""}Other secrets are managed under <a href="/secrets">OpenClaw Secrets</a>.`}</section>
${renderOverviewBento(status, pending, write)}
${renderMemoryHealth(status.memoryHealth, status.providers, status.features, nowMs, write, status.healthWatch, pending)}
${renderOperations(status.operations, nowMs)}
${renderWorkspaceMatrix(status.workspaceMatrix)}
${renderFeatureControls(status.featureCards, status.captureChunking, status.settings, write, pending, status.supersessionRecall)}
${renderChatModels(status.chatModels, write, pending)}
${renderCompactionModels(status.compactionModels, write)}
${renderExperience(status.experience, write)}
${renderAgentTemperaments(status.temperaments, write, pending)}
${renderLlmTaskMatrix(status.featureModels, status.settings, write, pending, view)}
${renderSubagentModels(status.subagentModels, write, pending)}
${renderSkillWorkshop(status.skillWorkshop, write)}
${renderObsidianVault(status.obsidianVault)}
${renderCredentials(status.credentials)}
${renderEmbeddingDimensionPlanner(status.embeddingDimensionProfiles)}
${renderReminderDecision(status.reminderDecision, write)}
${renderModelPreparation(status.modelPreparation, write, pending)}
${renderEmbeddingCardSsr(status, write)}
${renderInstanceCardSsr(status.localInference, write)}
${renderMediaCardSsr(status.mediaSpace, write)}
${renderReembeddingWorkflow(status.reembeddingWorkflow, write, status.modelPreparation)}
</main>
${renderCommandPalette(write)}${scriptHtml}</body>
</html>`;
}
