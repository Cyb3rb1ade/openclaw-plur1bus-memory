/**
 * Pure formatting, sanitization, context normalization, and catalog helpers
 * for the PLUR1BUS SSR Control UI. Zero `api.` references.
 */

import {
  CONTROL_UI_ACTION_FIELD,
  CONTROL_UI_FORM_TOKEN_FIELD,
} from "../control-ui-write.js";
import { groupModelChoices } from "../../featureModels.js";
import { EMBEDDING_PREPARATION_TARGETS } from "../../providers/local-model-artifacts.js";

export const CONTROL_UI_PATH = "/plugins/memory-lancedb-namespaced/control";
export const RECOMMENDED_EMBEDDING_MODEL = "jinaai/jina-embeddings-v5-text-nano-retrieval";

export const ACTIVE_REEMBEDDING_STATES = Object.freeze(new Set(["running", "validating", "switching", "rolling_back"]));
export const ACTIVE_MODEL_PREPARATION_STATES = Object.freeze(new Set(["downloading", "validating"]));
export const ACTIVE_REEMBEDDING_REFRESH_SECONDS = 5;

export const EDIT_CELL_RE = /^[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9*-]{1,64}$/;
export const VIEW_AGENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const VIEW_TAB_RE = /^(?:all|overview|features|models|skills|embeddings|security)$/;
export const MATRIX_MAX_COLUMNS = 4;
export const PENDING_STALE_MS = 3 * 60_000;

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function safeText(value, fallback = "—") {
  if (typeof value === "string" && value) return escapeHtml(value);
  if (typeof value === "number" && Number.isFinite(value)) return escapeHtml(String(value));
  return fallback;
}

export function safeInteger(value, fallback = null) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

export function safeFinite(value, fallback = null) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function formatBytes(value) {
  const bytes = safeInteger(value);
  if (bytes === null) return "not available";
  if (bytes < 1000) return `${bytes.toLocaleString("en-US")} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let scaled = bytes;
  let unit = -1;
  while (scaled >= 1000 && unit < units.length - 1) { scaled /= 1000; unit += 1; }
  return `<span title="${bytes.toLocaleString("en-US")} B">${scaled.toLocaleString("en-US", { maximumFractionDigits: scaled >= 100 ? 0 : 1 })} ${units[unit]}</span>`;
}

export function formatBytesPlain(value) {
  const bytes = safeInteger(value);
  if (bytes === null) return "—";
  if (bytes < 1000) return `${bytes.toLocaleString("en-US")} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let scaled = bytes;
  let unit = -1;
  while (scaled >= 1000 && unit < units.length - 1) { scaled /= 1000; unit += 1; }
  return `${scaled.toLocaleString("en-US", { maximumFractionDigits: scaled >= 100 ? 0 : 1 })} ${units[unit]}`;
}

export function describeObservedAge(observedAt, nowMs) {
  const at = safeInteger(observedAt);
  if (at === null || at === 0) return "not observed yet";
  const seconds = Math.max(0, Math.round((nowMs - at) / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min ago`;
}

export function renderAge(at, nowMs) {
  const value = safeInteger(at);
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return `<time datetime="${escapeHtml(date.toISOString())}">${escapeHtml(describeObservedAge(value, nowMs))}</time>`;
}

export function stateName(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : "unknown";
}

export function renderBadge(value, label = null) {
  const state = stateName(value);
  const text = typeof label === "string" && label.trim() ? label : state.replaceAll("_", " ");
  return `<span class="badge badge-${escapeHtml(state)}">${escapeHtml(text)}</span>`;
}

/**
 * Pure semantic CSS+HTML `?` help trigger & popover (zero `title="..."`, zero JS required).
 * In writable mode, client-script.js enhances with tap toggle, Escape dismiss, and viewport clamping.
 */
export function renderHelpTip(label, body, effect = "") {
  if (typeof body !== "string" || !body.trim()) return "";
  const heading = typeof label === "string" && label.trim() ? `<strong>${escapeHtml(label.trim())}</strong>` : "";
  const effectMarkup = typeof effect === "string" && effect.trim()
    ? `<em class="help-effect">${escapeHtml(effect.trim())}</em>`
    : "";
  const aria = typeof label === "string" && label.trim() ? `Help: ${label.trim()}` : "Help";
  return `<span class="help-tip" tabindex="0" role="note" aria-label="${escapeHtml(aria)}">?<span class="help-popover">${heading}<span>${escapeHtml(body.trim())}</span>${effectMarkup}</span></span>`;
}

export function activeReembeddingRefreshSeconds(workflow) {
  const migration = asObject(asObject(workflow).migration);
  return ACTIVE_REEMBEDDING_STATES.has(migration.state)
    ? ACTIVE_REEMBEDDING_REFRESH_SECONDS
    : null;
}

export function dashboardRefreshSeconds(status, write = null) {
  if (ACTIVE_MODEL_PREPARATION_STATES.has(asObject(status.modelPreparation).state)
    || asArray(asObject(status.reminderDecision).models).some((model) =>
      ACTIVE_MODEL_PREPARATION_STATES.has(model.state) || ["starting", "restarting"].includes(model.runtimeState))) {
    return ACTIVE_REEMBEDDING_REFRESH_SECONDS;
  }
  const activeCompaction = typeof asObject(asObject(write).compaction).active === "string"
    && asObject(asObject(write).compaction).active.length > 0;
  if (activeCompaction) return ACTIVE_REEMBEDDING_REFRESH_SECONDS;
  return activeReembeddingRefreshSeconds(status.reembeddingWorkflow);
}

export function writeContext(value) {
  const context = asObject(value);
  const mode = context.mode === "reranker" || context.mode === "all" ? context.mode : "off";
  const rawKeys = context.rerankerKeys && typeof context.rerankerKeys === "object" ? context.rerankerKeys : null;
  const keyConfigured = context.keyConfigured === true;
  const rerankerKeys = rawKeys
    ? {
        cohere: rawKeys.cohere === true,
        jina: rawKeys.jina === true,
        voyage: rawKeys.voyage === true,
        remote: rawKeys.remote !== false,
        ...(typeof rawKeys.storedKey === "string" ? { storedKey: rawKeys.storedKey } : {}),
      }
    : { cohere: keyConfigured, jina: false, voyage: false, remote: true };
  return {
    mode,
    reranker: mode !== "off",
    embedding: mode === "all",
    skills: mode === "all",
    token: typeof context.token === "string" ? context.token : "",
    result: typeof context.result === "string" ? context.result : "",
    refused: context.refused === true,
    keyConfigured: keyConfigured || rerankerKeys.cohere === true,
    rerankerKeys,
    reembeddingConfirmed: typeof context.reembeddingConfirmed === "boolean" ? context.reembeddingConfirmed : null,
    edit: mode === "all" && typeof context.edit === "string" && EDIT_CELL_RE.test(context.edit) ? context.edit : "",
    nonce: typeof context.nonce === "string" && /^[A-Za-z0-9+/=_-]{16,64}$/.test(context.nonce) ? context.nonce : "",
    compaction: mode === "all" && context.compaction && typeof context.compaction === "object"
      ? context.compaction
      : null,
    embeddingProfiles: Array.isArray(context.embeddingProfiles) ? context.embeddingProfiles : null,
    // 7.27.0: the Embedding card's read-only view for the server-rendered page (null before the copy driver exists).
    reembedding: mode === "all" && context.reembedding && typeof context.reembedding === "object" ? context.reembedding : null,
  };
}

export function formStart(write, action, { className = "switch-form", confirm = "" } = {}) {
  const parts = [
    `class="${escapeHtml(className)}"`,
    'method="post"',
    `action="${CONTROL_UI_PATH}"`,
    `data-action="${escapeHtml(action)}"`,
  ];
  if (confirm) parts.push(`data-confirm="${escapeHtml(confirm)}"`);
  return `<form ${parts.join(" ")}>`
    + `<input type="hidden" name="${CONTROL_UI_FORM_TOKEN_FIELD}" value="${escapeHtml(write.token)}">`
    + `<input type="hidden" name="${CONTROL_UI_ACTION_FIELD}" value="${escapeHtml(action)}">`;
}

export function pendingContext(status, nowMs) {
  const pending = asObject(status.pending);
  const ids = new Set(asArray(pending.ids).filter((id) => typeof id === "string"));
  const savedAt = safeInteger(pending.savedAt);
  const stale = savedAt !== null && nowMs - savedAt > PENDING_STALE_MS;
  return { status: typeof pending.status === "string" ? pending.status : "unknown", ids, count: ids.size, savedAt, stale };
}

export function pendingMark(pending, id) {
  return pending && pending.ids.has(id)
    ? '<span class="pending-mark" title="Saved, not yet running">pending</span>'
    : "";
}

export function renderModelOptions(models, selected, { permissions = false } = {}) {
  return groupModelChoices(models).map((group) => `<optgroup label="${escapeHtml(group.label)}">`
    + group.models.map((model) => {
      const name = model.catalogName || model.label || model.id;
      const alias = model.alias || (model.label && model.label !== model.id && model.label !== name ? model.label : "");
      const label = `${name}${name === model.id ? "" : ` · ${model.id}`}${alias && alias !== name ? ` · ${alias}` : ""}`;
      return `<option value="${escapeHtml(model.id)}"${model.id === selected ? " selected" : ""}>${escapeHtml(label)}${permissions && model.requiresPermission ? " †" : ""}</option>`;
    }).join("") + "</optgroup>").join("");
}

const FAMILY_META = Object.freeze({
  "jinaai/jina-embeddings-v5-text-nano-retrieval": Object.freeze({
    family: "jina-v5-nano",
    familyLabel: "JinaAI v5 Text Nano",
    description: "Recommended. Level with v3 on ranking in the lab test, clearer separation from noise, three times the migration speed, half the memory.",
    recommendedProfile: "jina-v5-nano-768",
    order: 0,
  }),
  "google/embeddinggemma-2": Object.freeze({
    family: "embeddinggemma-2",
    familyLabel: "EmbeddingGemma 2",
    description: "Apache-2.0, commercially usable, 8K context, about 350 MB. Default for newly created stores that choose no provider.",
    recommendedProfile: "embeddinggemma-2-768",
    order: 1,
  }),
  "jinaai/jina-embeddings-v3": Object.freeze({
    family: "jina-v3",
    familyLabel: "JinaAI v3 Multilingual",
    description: "Kept for existing installs; 89 languages, Matryoshka widths up to 1024 dimensions.",
    recommendedProfile: "jina-v3-multilingual-1024",
    order: 2,
  }),
  "intfloat/multilingual-e5-small": Object.freeze({
    family: "e5-multilingual",
    familyLabel: "E5 Multilingual Small",
    description: "Small, keyless, commercially usable, fixed 384 dimensions.",
    recommendedProfile: "e5-multilingual-384",
    order: 3,
  }),
});

/**
 * Fallback 18-profile catalog built directly from EMBEDDING_PREPARATION_TARGETS
 * when the backend catalog export is not supplied.
 */
export function buildFallbackEmbeddingCatalog() {
  return EMBEDDING_PREPARATION_TARGETS.map((entry) => {
    const meta = FAMILY_META[entry.model] || {
      family: entry.model,
      familyLabel: entry.model,
      description: "",
      recommendedProfile: "",
      order: 9,
    };
    const sizeMb = Math.round((entry.artifactBytes || 0) / 1_000_000);
    return Object.freeze({
      profile: entry.id,
      id: entry.id,
      model: entry.model,
      family: meta.family,
      familyLabel: meta.familyLabel,
      label: `${meta.familyLabel}, ${entry.dimensions} dimensions`,
      dimensions: entry.dimensions,
      sizeMb,
      license: entry.license || "MIT",
      requiresLicenseAck: entry.commercialUse === false,
      recommended: entry.id === "jina-v5-nano-768",
      description: meta.description,
      order: meta.order,
    });
  }).sort((a, b) => a.order - b.order || b.dimensions - a.dimensions);
}
