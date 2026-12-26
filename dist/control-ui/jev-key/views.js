/**
 * dist/control-ui/jev-key/views.js
 *
 * Pure DOM view renderers & 2026 UI primitives for the native PLUR1BUS SPA.
 * 100% XSS-safe (textContent and DOM APIs only; zero raw HTML parsing).
 */

import {
  formatBytes,
  formatDecisionError,
  formatNumber,
  formatRelativeAge,
  localizeCard,
  localizeChunkingChoice,
  localizeCredential,
  localizeDependency,
  localizeEmbeddingProfile,
  localizeExperienceReason,
  localizeExperienceText,
  localizeFeatureReason,
  localizeGatewaySignal,
  localizeLlmFailureHint,
  localizeLlmTask,
  localizeObsidianCommand,
  localizeOpsRuntime,
  localizePausedHook,
  localizeReembeddingStep,
  localizeRerankerChoice,
  localizeRpcResult,
  localizeSetting,
  localizeTemperamentPreset,
  localizeValueLabel,
  statusLabel,
} from "./i18n.js";
import {
  renderCapacityGauges,
  renderFeatureDonut,
  renderPartitionBarChart,
  renderPipelineDiagram,
  renderSparkline,
  renderSupersessionChart,
} from "./charts.js";

export const VIEW_IDS = Object.freeze([
  "overview",
  "features",
  "models",
  "skills",
  "embeddings",
  "reminders",
  "workspaces",
]);

export const CATEGORY_IDS = Object.freeze([
  "all",
  "core",
  "recall",
  "emotion",
  "consolidation",
  "obsidian",
  "runtime",
]);

// Fallback card -> category map if connected to an older backend without category metadata.
export const FALLBACK_CARD_CATEGORY = Object.freeze({
  capture: "core",
  embedding: "core",
  neo: "core",
  recall: "recall",
  reranker: "recall",
  "semantic-lens": "recall",
  "query-refinement": "recall",
  "decision-trace": "recall",
  "semantic-compression": "recall",
  "temporal-context": "recall",
  reactivation: "recall",
  contradiction: "recall",
  "emotion-t3": "emotion",
  "persona-voice": "emotion",
  "style-directive": "emotion",
  "reaction-nudge": "emotion",
  "reply-outcome": "emotion",
  "dream-echo": "consolidation",
  rem: "consolidation",
  "daily-consolidation": "consolidation",
  merging: "consolidation",
  "knowledge-promotion": "consolidation",
  "skill-miner": "consolidation",
  afterthought: "consolidation",
  continuity: "consolidation",
  "meta-cognition": "consolidation",
  obsidian: "obsidian",
  "morning-review": "obsidian",
  "evening-review": "obsidian",
  gc: "runtime",
  "feature-cron": "runtime",
  "critical-push": "runtime",
  reminders: "runtime",
  runtime: "runtime",
});

export const FALLBACK_CAPTURE_CHUNKING = Object.freeze([
  { id: "automatisch", label: "Automatic (Jev)", detail: "Jev decides per message: coherent pieces stay whole, independent points split, uncertain cases keep both." },
  { id: "beides", label: "Both", detail: "Keeps the whole message and stores its parts alongside (best recall: 64%)." },
  { id: "geteilt", label: "Parts only", detail: "Stores only split parts; saves storage but reduces context (49%)." },
  { id: "ganz", label: "Whole", detail: "No splitting; message stays as one row (36%)." },
]);

export const FALLBACK_RERANKER_CHOICES = Object.freeze([
  { id: "local-bge", label: "Local BGE", detail: "Multilingual, bundled, local, no API key.", provider: "local-transformers", model: "woxpas-ai/bge-reranker-v2-m3-onnx", needsKey: false },
  { id: "local-jina", label: "Local JinaAI", detail: "Multilingual Jina reranker v2, local, no API key.", provider: "local-transformers", model: "jinaai/jina-reranker-v2-base-multilingual", needsKey: false },
  { id: "cohere", label: "Cohere", detail: "Hosted reranking via Cohere API.", provider: "cohere", model: null, needsKey: true },
  { id: "jina", label: "JinaAI (Hosted)", detail: "Hosted JinaAI reranking API.", provider: "jina", model: null, needsKey: true },
  { id: "voyage", label: "Voyage AI", detail: "Hosted Voyage reranking API.", provider: "voyage", model: null, needsKey: true },
  { id: "remote", label: "Custom Remote", detail: "Custom OpenAI/Cohere/Jina/TEI compatible reranker endpoint.", provider: "remote", model: null, needsKey: false },
  { id: "disabled", label: "Off", detail: "No reranking; raw vector similarity order.", provider: "disabled", model: null, needsKey: false },
]);

export const FALLBACK_EMBEDDING_PROFILES = Object.freeze([
  ...[768, 512, 256, 128, 64, 32].map((d) => ({
    profile: `jina-v5-nano-${d}`, family: "JinaAI v5 Text Nano", label: `JinaAI v5 Text Nano (${d}d)`,
    dimensions: d, license: "CC-BY-NC-4.0", requiresLicenseAck: true, recommended: d === 768,
    description: "Fastest & sharpest local retrieval model in PLUR1BUS benchmarks. Non-commercial license.",
  })),
  ...[1024, 768, 512, 256, 128, 64, 32].map((d) => ({
    profile: `jina-v3-multilingual-${d}`, family: "JinaAI v3 Multilingual", label: `JinaAI v3 Multilingual (${d}d)`,
    dimensions: d, license: "CC-BY-NC-4.0", requiresLicenseAck: true, recommended: false,
    description: "89-language Matryoshka model kept for existing installs. Non-commercial license.",
  })),
  ...[768, 512, 256, 128].map((d) => ({
    profile: `embeddinggemma-2-${d}`, family: "EmbeddingGemma 2", label: `EmbeddingGemma 2 (${d}d)`,
    dimensions: d, license: "Apache-2.0", requiresLicenseAck: false, recommended: false,
    description: "Apache-2.0 commercially usable, 8K context, ~350 MB.",
  })),
  {
    profile: "e5-multilingual-384", family: "E5 Multilingual", label: "E5 Multilingual (384d)",
    dimensions: 384, license: "MIT", requiresLicenseAck: false, recommended: false,
    description: "Compact keyless multilingual baseline, commercially usable.",
  },
]);

export const CREDENTIAL_META = Object.freeze([
  ["embedding", "Embedding", "embedding.apiKey", "Turns text into vectors for storage and recall."],
  ["embeddingFallback", "Embedding fallback", "embedding.fallback.apiKey", "Fallback embedding provider during primary outage."],
  ["reranker", "Reranker", "reranker.apiKey", "Re-orders recall candidates for relevance."],
  ["merging", "Merging", "merging.apiKey", "Decides whether similar memories describe the same fact."],
  ["knowledgePromotion", "Knowledge promotion", "schicht15.apiKey", "Promotes recurring findings into KNOWLEDGE.md."],
  ["skillMiner", "Skill Miner", "skillMiner.apiKey", "Extracts reusable workflow skills from conversations."],
  ["criticalPush", "Critical push", "criticalPush.apiKey", "Classifies and pushes urgent memory findings."],
  ["emotionTier3", "Emotion Tier 3", "emotion.t3.apiKey", "Deep affective turn analysis."],
  ["remindersJev", "Reminders Jev", "reminders.jev.apiKey", "Hosted TypeSafe Jev reminder decision endpoint."],
  ["captureChunkingJev", "Capture Chunking Jev", "captureChunkingJev.apiKey", "Hosted TypeSafe Jev turn-splitting classifier."],
]);

const PARTITION_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/i;
const SAFE_HTTP_URL_RE = /^https:\/\/huggingface\.co\//i;
const COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const PROVIDER_LABELS = Object.freeze({
  anthropic: "Anthropic", openai: "OpenAI", google: "Google",
  "google-gemini-cli": "Google Gemini CLI", nvidia: "NVIDIA", xai: "xAI",
  moonshot: "Moonshot", "kimi-coding": "Kimi Coding", "copilot-proxy": "Copilot Proxy",
  perplexity: "Perplexity", deepseek: "DeepSeek",
});

export function el(doc, tag, attrs = null, ...children) {
  const node = doc.createElement(tag);
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === "className") node.className = String(val);
      else if (key === "text") node.textContent = String(val);
      else if (key === "style" && typeof val === "object") Object.assign(node.style, val);
      else if (key.startsWith("on") && typeof val === "function") node.addEventListener(key.slice(2).toLowerCase(), val);
      else if (key === "disabled" || key === "checked" || key === "open" || key === "required" || key === "selected") node[key] = Boolean(val);
      else if (key === "value") node.value = String(val);
      else node.setAttribute(key, val === true ? "" : String(val));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" || typeof child === "number" ? doc.createTextNode(String(child)) : child);
  }
  return node;
}

/**
 * Mark a field that is saved by its own button: the app carries an unsaved value over a re-render and drops it once the
 * action with the same busy key succeeded.
 * @param {object} ctx View context; `fieldDraft(key)` returns the unsaved value, if any.
 * @param {string} key Busy key of the action that saves the field.
 * @param {HTMLElement} node Input or select, already holding the saved value.
 * @returns {HTMLElement} The same node.
 */
function keepDraft(ctx, key, node) {
  node.setAttribute("data-draft-key", key);
  node.setAttribute("data-draft-base", node.value);
  const draft = ctx.fieldDraft?.(key);
  if (draft !== undefined) node.value = draft;
  return node;
}

/**
 * Text with `code` spans as DOM nodes: backtick pairs become <code> elements, everything else stays a text node
 * (never as markup). An unpaired backtick stays as it is.
 * @param {Document} doc Document.
 * @param {string} text Text with optional `code` spans.
 * @returns {Array<string|Node>} Children for el().
 */
export function richText(doc, text) {
  const parts = String(text ?? "").split("`");
  if (parts.length % 2 === 0) return [String(text ?? "")];
  return parts.map((part, index) => (index % 2 === 1 ? el(doc, "code", { text: part }) : part)).filter((part) => part !== "");
}

/**
 * Body paragraph of the confirm dialog: line breaks kept, `code` spans as DOM nodes, never markup from data.
 * @param {Document} doc Document.
 * @param {string} body Dialog text with optional `code` spans.
 * @returns {Node} The paragraph element.
 */
export function renderConfirmBody(doc, body) {
  return el(doc, "p", { className: "pb-panel-desc", style: { whiteSpace: "pre-line" } }, richText(doc, body));
}

/**
 * A skill slug as one unbreakable code span: one line, cut with an ellipsis when too long, full name in the title.
 * @param {Document} doc Document.
 * @param {string} name Slug.
 * @returns {Node} The code element.
 */
function slugCode(doc, name) {
  const text = String(name ?? "");
  return el(doc, "code", { className: "pb-slug", title: text, text });
}

export function badgeTone(state) {
  if (["ready", "enabled", "complete", "configured", "active", "ok"].includes(state)) return "is-ok";
  if (["degraded", "current", "attention", "missing", "pending_review", "activation_partial", "downloading", "validating", "warning", "interrupted", "next"].includes(state)) return "is-warn";
  if (["failed", "disabled", "unavailable", "invalid", "critical", "blocked"].includes(state)) return "is-danger";
  if (["host_route", "running", "switching", "rolling_back"].includes(state)) return "is-info";
  return "is-muted";
}

export function renderBadge(doc, state, lang, labelOverride = "") {
  const text = labelOverride || statusLabel(state, lang);
  return el(doc, "span", { className: `pb-badge ${badgeTone(state)}`, text });
}

/**
 * Accessible `?` Help/Info trigger + XSS-safe hover/focus/click popover.
 * Auto-clamps left/right alignment against the viewport edge and closes cleanly
 * on Escape or outside click.
 */
export function renderHelpTip(doc, { label = "", body = "", effect = "", align = "left", t } = {}) {
  if (!body && !effect) return null;
  const aria = typeof t === "function" ? t("helpLabel", { topic: label || "Info" }) : `Info: ${label || "Info"}`;
  const effectPrefix = typeof t === "function" ? t("helpEffectPrefix") : "Effect";

  const popover = el(doc, "div", { className: "pb-help-popover", role: "tooltip" },
    label ? el(doc, "div", { className: "pb-help-title", text: label }) : null,
    body ? el(doc, "div", { className: "pb-help-body", text: body }) : null,
    effect ? el(doc, "div", { className: "pb-help-effect", text: `${effectPrefix}: ${effect}` }) : null,
  );

  const btn = el(doc, "button", {
    type: "button",
    className: "pb-help-tip",
    "aria-label": aria,
    "aria-expanded": "false",
    "aria-haspopup": "dialog",
    "data-help-tip": label || "info",
    text: "?",
  });

  const wrap = el(doc, "span", {
    className: `pb-help-wrap${align === "right" ? " is-align-right" : ""}`,
  }, btn, popover);

  const clampEdge = () => {
    if (align === "right") return;
    const winW = doc?.defaultView?.innerWidth || 0;
    const rect = typeof wrap.getBoundingClientRect === "function" ? wrap.getBoundingClientRect() : null;
    if (rect && winW > 0) {
      wrap.classList.toggle("is-align-right", rect.left + 300 > winW);
    }
  };

  let cleanupDoc = null;
  const close = () => {
    wrap.classList.remove("is-open");
    btn.setAttribute("aria-expanded", "false");
    if (cleanupDoc) {
      cleanupDoc();
      cleanupDoc = null;
    }
  };

  btn.addEventListener("mouseenter", clampEdge);
  btn.addEventListener("focus", clampEdge);
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    const willOpen = !wrap.classList.contains("is-open");
    // Close any sibling open popovers cleanly
    if (typeof doc.querySelectorAll === "function") {
      for (const other of doc.querySelectorAll(".pb-help-wrap")) {
        if (other !== wrap && other.classList.contains("is-open")) {
          other.classList.remove("is-open");
          other.querySelector?.(".pb-help-tip")?.setAttribute?.("aria-expanded", "false");
        }
      }
    }
    if (!willOpen) {
      close();
      return;
    }
    clampEdge();
    wrap.classList.add("is-open");
    btn.setAttribute("aria-expanded", "true");
    const onOutside = (e) => {
      if (!wrap.contains(e.target)) close();
    };
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        btn.focus?.();
      }
    };
    doc.addEventListener("click", onOutside, true);
    doc.addEventListener("keydown", onKey, true);
    cleanupDoc = () => {
      doc.removeEventListener("click", onOutside, true);
      doc.removeEventListener("keydown", onKey, true);
    };
  });

  return wrap;
}

export function renderProgress(doc, value, max, tone = "") {
  const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
  const safeVal = Number.isFinite(value) && value >= 0 ? Math.min(value, safeMax) : 0;
  const pct = Math.round((safeVal / safeMax) * 100);
  return el(doc, "div", { className: "pb-progress", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100 },
    el(doc, "div", { className: `pb-progress-fill ${tone}`, style: { width: `${pct}%` } }),
  );
}

export function renderSwitch(doc, { checked, disabled, busy, ariaLabel, onToggle }) {
  return el(doc, "button", {
    type: "button",
    role: "switch",
    className: "pb-switch",
    "aria-checked": checked ? "true" : "false",
    "aria-label": ariaLabel,
    "aria-busy": busy ? "true" : undefined,
    disabled: Boolean(disabled || busy),
    onClick: () => { if (!disabled && !busy) onToggle(!checked); },
  }, el(doc, "span", { className: "pb-switch-thumb" }));
}

export function renderSegmented(doc, { options, value, disabled, busy, ariaLabel, onChange }) {
  return el(doc, "div", { className: "pb-segmented", role: "radiogroup", "aria-label": ariaLabel },
    options.map((opt) => {
      const active = opt.value === value;
      return el(doc, "button", {
        type: "button",
        role: "radio",
        "aria-checked": active ? "true" : "false",
        className: `pb-seg-btn${active ? " is-active" : ""}`,
        disabled: Boolean(disabled || busy),
        text: opt.label,
        onClick: () => { if (!disabled && !busy && !active) onChange(opt.value); },
      });
    }),
  );
}

function groupModels(models = []) {
  const groups = new Map();
  for (const model of Array.isArray(models) ? models : []) {
    if (!model || typeof model.id !== "string" || !model.id.includes("/")) continue;
    const provider = model.provider || model.id.slice(0, model.id.indexOf("/"));
    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider).push(model);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => COLLATOR.compare(a, b))
    .map(([provider, list]) => ({
      provider,
      label: PROVIDER_LABELS[provider] || provider,
      models: [...list].sort((a, b) => COLLATOR.compare(a.catalogName || a.label || a.id, b.catalogName || b.label || b.id)),
    }));
}

function formatModelDisplay(model, permissions = false) {
  if (!model) return "";
  const name = model.catalogName || model.label || model.id;
  const alias = model.alias || (model.label && model.label !== model.id && model.label !== name ? model.label : "");
  const suffix = permissions && model.requiresPermission ? " †" : "";
  return `${name}${alias && alias !== name ? ` (${alias})` : ""}${suffix}`;
}

export function renderModelCombobox(doc, {
  models = [],
  value = "",
  emptyLabel = "Default",
  disabled = false,
  busy = false,
  permissions = false,
  ariaLabel = "Model",
  t,
  onSelect,
}) {
  const safeModels = Array.isArray(models) ? models : [];
  const selectedModel = value ? safeModels.find((m) => m.id === value) : null;
  const display = value
    ? (selectedModel ? formatModelDisplay(selectedModel, permissions) : `${value} (${t("notConfigured")})`)
    : emptyLabel;

  const wrap = el(doc, "div", { className: "pb-combo" });
  let popover = null;
  let cleanupOutside = null;
  let highlightIndex = -1;

  const close = () => {
    if (popover) {
      popover.remove();
      popover = null;
    }
    if (cleanupOutside) {
      cleanupOutside();
      cleanupOutside = null;
    }
    trigger.setAttribute("aria-expanded", "false");
  };

  const trigger = el(doc, "button", {
    type: "button",
    className: "pb-combo-trigger",
    "aria-label": ariaLabel,
    "aria-haspopup": "listbox",
    "aria-expanded": "false",
    disabled: Boolean(disabled || busy),
    onClick: () => {
      if (popover) {
        close();
        return;
      }
      open();
    },
  },
    el(doc, "span", { className: "pb-combo-value", text: busy ? t("saving") : display }),
    el(doc, "span", { className: "pb-muted", text: "▾", "aria-hidden": "true" }),
  );

  const open = () => {
    const search = el(doc, "input", {
      type: "search",
      className: "pb-input",
      placeholder: t("modelsSearchPlaceholder", { n: safeModels.length }),
      "aria-label": ariaLabel,
    });
    const listEl = el(doc, "div", { className: "pb-combo-list", role: "listbox" });
    let flatItems = [];

    const renderOptions = (query) => {
      listEl.textContent = "";
      flatItems = [];
      highlightIndex = -1;
      const q = query.trim().toLowerCase();

      if (!q || emptyLabel.toLowerCase().includes(q)) {
        const emptyOpt = el(doc, "button", {
          type: "button",
          role: "option",
          "aria-selected": value === "" ? "true" : "false",
          className: `pb-combo-opt${value === "" ? " is-selected" : ""}`,
          onClick: () => { close(); if (value !== "") onSelect(""); },
        }, el(doc, "span", { text: emptyLabel }));
        listEl.appendChild(emptyOpt);
        flatItems.push(emptyOpt);
      }

      const groups = groupModels(safeModels);
      for (const group of groups) {
        const matched = group.models.filter((m) => {
          if (!q) return true;
          const hay = `${m.id} ${m.catalogName || ""} ${m.label || ""} ${m.alias || ""} ${group.label}`.toLowerCase();
          return hay.includes(q);
        });
        if (!matched.length) continue;
        listEl.appendChild(el(doc, "div", { className: "pb-combo-group", text: group.label }));
        for (const m of matched) {
          const isSel = m.id === value;
          const optBtn = el(doc, "button", {
            type: "button",
            role: "option",
            "aria-selected": isSel ? "true" : "false",
            className: `pb-combo-opt${isSel ? " is-selected" : ""}`,
            onClick: () => { close(); if (m.id !== value) onSelect(m.id); },
          },
            el(doc, "span", { text: formatModelDisplay(m, permissions) }),
            el(doc, "span", { className: "pb-combo-opt-sub", text: m.id }),
          );
          listEl.appendChild(optBtn);
          flatItems.push(optBtn);
        }
      }

      if (!flatItems.length) {
        listEl.appendChild(el(doc, "div", { className: "pb-muted", style: { padding: "8px" }, text: t("modelsNoMatch") }));
      }
    };

    const setHighlight = (idx) => {
      if (!flatItems.length) return;
      highlightIndex = ((idx % flatItems.length) + flatItems.length) % flatItems.length;
      flatItems.forEach((btn, i) => btn.classList.toggle("is-highlighted", i === highlightIndex));
      flatItems[highlightIndex]?.scrollIntoView?.({ block: "nearest" });
    };

    search.addEventListener("input", () => renderOptions(search.value));
    search.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); close(); trigger.focus(); }
      else if (event.key === "ArrowDown") { event.preventDefault(); setHighlight(highlightIndex + 1); }
      else if (event.key === "ArrowUp") { event.preventDefault(); setHighlight(highlightIndex - 1); }
      else if (event.key === "Enter" && highlightIndex >= 0 && flatItems[highlightIndex]) {
        event.preventDefault();
        flatItems[highlightIndex].click();
      }
    });

    renderOptions("");
    popover = el(doc, "div", { className: "pb-combo-popover" }, search, listEl);
    wrap.appendChild(popover);
    trigger.setAttribute("aria-expanded", "true");
    search.focus();

    const onDocDown = (event) => {
      if (!wrap.contains(event.target)) close();
    };
    doc.addEventListener("pointerdown", onDocDown, true);
    cleanupOutside = () => doc.removeEventListener("pointerdown", onDocDown, true);
  };

  wrap.appendChild(trigger);
  return wrap;
}

/**
 * Render one setting. A guarded setting (security-relevant switch) is editable
 * only with operator.admin; with write access alone it is shown locked, with a
 * note that says why. `runAction` routes it to plur1bus.control.adminAction.
 * A fixed setting (the config schema allows one value) is locked for everyone.
 */
export function renderSettingControl(doc, setting, ctx, opts = {}) {
  const guarded = setting?.guarded === true;
  if (setting?.fixed === true) {
    const row = renderSettingControlRow(doc, setting, { ...ctx, canWriteAll: false }, opts);
    row.appendChild(el(doc, "div", { className: "pb-setting-help", "data-setting-fixed": "true", text: ctx.t("settingFixed") }));
    return row;
  }
  const canEdit = guarded ? ctx.canAdminAll === true : ctx.canWriteAll;
  const row = renderSettingControlRow(doc, setting, { ...ctx, canWriteAll: canEdit }, opts);
  if (guarded && !canEdit && ctx.canWriteAll && row && typeof row.appendChild === "function") {
    row.appendChild(el(doc, "div", {
      className: "pb-setting-help pb-guarded-note",
      "data-admin-required": "true",
      text: ctx.t("guardedNeedsAdmin"),
    }));
  }
  return row;
}

function renderSettingControlRow(doc, setting, ctx, { models = [] } = {}) {
  const { t, lang, pendingSet, canWriteAll, busyKeys, runAction } = ctx;
  const busyKey = `setting:${setting.id}`;
  const isBusy = busyKeys.has(busyKey);
  const isPending = pendingSet.has(setting.id);
  const loc = localizeSetting(setting, lang);
  const labelText = loc.label || setting.label || setting.id;
  const help = loc.help || "";
  const labelRow = el(doc, "div", { className: "pb-setting-label" },
    labelText,
    help
      ? renderHelpTip(doc, {
          label: labelText,
          body: help,
          effect: t("effectReload"),
          t,
        })
      : null,
    isPending ? el(doc, "span", { className: "pb-pending-chip", text: t("pendingBadge") }) : null,
  );

  if (setting.type === "boolean") {
    return el(doc, "div", { className: "pb-setting-row", "data-setting-id": setting.id },
      el(doc, "div", { className: "pb-setting-inline" },
        el(doc, "div", null, labelRow, help ? el(doc, "div", { className: "pb-setting-help", text: help }) : null),
        renderSwitch(doc, {
          checked: setting.value === true,
          disabled: !canWriteAll,
          busy: isBusy,
          ariaLabel: labelText,
          onToggle: (next) => runAction(busyKey, "setting.set", { setting: setting.id, value: String(next) }),
        }),
      ),
    );
  }

  if (setting.type === "enum" && Array.isArray(setting.values) && setting.values.length <= 4) {
    return el(doc, "div", { className: "pb-setting-row", "data-setting-id": setting.id },
      labelRow,
      help ? el(doc, "div", { className: "pb-setting-help", text: help }) : null,
      renderSegmented(doc, {
        options: setting.values.map((v) => ({ value: v, label: localizeValueLabel(setting, v, lang, t) })),
        value: setting.value,
        disabled: !canWriteAll,
        busy: isBusy,
        ariaLabel: labelText,
        onChange: (next) => runAction(busyKey, "setting.set", { setting: setting.id, value: String(next) }),
      }),
    );
  }

  if (setting.type === "model") {
    return el(doc, "div", { className: "pb-setting-row", "data-setting-id": setting.id },
      labelRow,
      help ? el(doc, "div", { className: "pb-setting-help", text: help }) : null,
      renderModelCombobox(doc, {
        models,
        value: typeof setting.value === "string" ? setting.value : "",
        emptyLabel: t("modelsNoHostDefault"),
        disabled: !canWriteAll,
        busy: isBusy,
        permissions: true,
        ariaLabel: labelText,
        t,
        onSelect: (next) => runAction(busyKey, "setting.set", { setting: setting.id, value: next }),
      }),
    );
  }

  if (setting.type === "number" && setting.range) {
    const min = Number.isFinite(setting.min) ? setting.min : 0;
    const max = Number.isFinite(setting.max) ? setting.max : 1000;
    const numericVal = typeof setting.value === "number" && Number.isFinite(setting.value) ? setting.value : min;
    const clamped = Math.max(min, Math.min(max, numericVal));
    const unit = loc.unit ? ` ${loc.unit}` : (setting.id.endsWith("Ms") ? " ms" : "");
    const out = el(doc, "output", { className: "pb-mono pb-num", style: { whiteSpace: "nowrap" }, text: `${clamped}${unit}` });
    const range = keepDraft(ctx, busyKey, el(doc, "input", {
      type: "range",
      className: "pb-range",
      min,
      max,
      step: setting.integer === false ? "any" : "1",
      value: clamped,
      disabled: !canWriteAll || isBusy,
      "aria-label": labelText,
      onInput: (e) => { out.textContent = `${e.target.value}${unit}`; },
    }));
    // A running value outside the control's range stays readable until the slider moves.
    out.textContent = `${Number(range.value) === clamped ? numericVal : range.value}${unit}`;
    const saveBtn = el(doc, "button", {
      type: "button",
      className: "pb-btn pb-btn-sm",
      disabled: !canWriteAll || isBusy,
      text: isBusy ? t("saving") : t("save"),
      onClick: () => runAction(busyKey, "setting.set", { setting: setting.id, value: String(range.value) }),
    });
    return el(doc, "div", { className: "pb-setting-row", "data-setting-id": setting.id },
      labelRow,
      help ? el(doc, "div", { className: "pb-setting-help", text: help }) : null,
      el(doc, "div", { className: "pb-setting-control" }, range, out, saveBtn),
    );
  }

  if (setting.type === "number") {
    const unit = loc.unit ? ` ${loc.unit}` : "";
    const input = keepDraft(ctx, busyKey, el(doc, "input", {
      type: "number",
      className: "pb-input pb-num",
      value: setting.value === null || setting.value === undefined ? "" : String(setting.value),
      min: Number.isFinite(setting.min) ? setting.min : undefined,
      max: Number.isFinite(setting.max) ? setting.max : undefined,
      step: setting.integer === false ? "any" : "1",
      disabled: !canWriteAll || isBusy,
      "aria-label": labelText,
    }));
    const submit = () => {
      if (typeof input.reportValidity === "function" && !input.reportValidity()) return;
      runAction(busyKey, "setting.set", { setting: setting.id, value: String(input.value) });
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } });
    return el(doc, "div", { className: "pb-setting-row", "data-setting-id": setting.id },
      labelRow,
      help ? el(doc, "div", { className: "pb-setting-help", text: help }) : null,
      el(doc, "div", { className: "pb-setting-control" },
        input,
        unit ? el(doc, "span", { className: "pb-muted", text: unit.trim() }) : null,
        el(doc, "button", {
          type: "button",
          className: "pb-btn pb-btn-sm",
          disabled: !canWriteAll || isBusy,
          text: isBusy ? t("saving") : t("save"),
          onClick: submit,
        }),
      ),
    );
  }

  // Fallback select for large enums / strings
  const select = keepDraft(ctx, busyKey, el(doc, "select", {
    className: "pb-select",
    disabled: !canWriteAll || isBusy,
    "aria-label": labelText,
  }, (Array.isArray(setting.values) ? setting.values : []).map((candidate) => el(doc, "option", {
    value: String(candidate),
    selected: candidate === setting.value,
    text: localizeValueLabel(setting, candidate, lang, t),
  }))));
  return el(doc, "div", { className: "pb-setting-row", "data-setting-id": setting.id },
    labelRow,
    help ? el(doc, "div", { className: "pb-setting-help", text: help }) : null,
    el(doc, "div", { className: "pb-setting-control" },
      select,
      el(doc, "button", {
        type: "button",
        className: "pb-btn pb-btn-sm",
        disabled: !canWriteAll || isBusy,
        text: isBusy ? t("saving") : t("save"),
        onClick: () => runAction(busyKey, "setting.set", { setting: setting.id, value: String(select.value) }),
      }),
    ),
  );
}

/* --------------------------------------------------------------------------
 * VIEW 1: Overview & Health
 * -------------------------------------------------------------------------- */
export function renderOverviewView(doc, ctx) {
  const { status, controlUi, state, setState, t, lang, nowMs, canWriteAll, busyKeys, runAction, navigateTab, telemetry = [] } = ctx;
  const health = status.memoryHealth || {};
  const cards = health.cards || {};
  const byAgent = Array.isArray(cards.byAgent) ? cards.byAgent : [];
  const byPrimary = Array.isArray(cards.byPrimaryAgent) ? cards.byPrimaryAgent : [];
  const byWorkspace = Array.isArray(cards.byWorkspace) ? cards.byWorkspace : [];
  const byUser = Array.isArray(cards.byUser) ? cards.byUser : [];
  const counted = byAgent.filter((entry) => Number.isSafeInteger(entry?.cards));
  const totalCards = counted.length ? counted.reduce((sum, entry) => sum + entry.cards, 0) : null; // null: nothing counted yet, shown as a dash

  const ops = status.operations || {};
  const gc = ops.gc || {};
  const pressure = ops.pressure || null;
  const gcByAgent = new Map(
    (Array.isArray(gc.agents) ? gc.agents : [])
      .filter((g) => g && typeof g.id === "string")
      .map((g) => [g.id, g]),
  );

  const featureCards = ctx.featureCards;
  const runningFeat = featureCards.filter((c) => c.effective === true).length;
  const blockedFeat = featureCards.filter((c) => c.configured === true && c.effective !== true).length;
  const offFeat = featureCards.length - runningFeat - blockedFeat;

  const watch = status.healthWatch || {};
  const llmFailCount = (Array.isArray(watch.llm?.failures) ? watch.llm.failures : []).reduce((s, r) => s + (Number(r.count) || 0), 0);
  const gwSignalCount = (Array.isArray(watch.gateway?.signals) ? watch.gateway.signals : []).reduce((s, r) => s + (Number(r.count) || 0), 0);
  const totalSignals = llmFailCount + gwSignalCount;
  const gwUnknown = watch.gateway?.attempted === true && watch.gateway.readable !== true;

  const cardsSeries = telemetry.map((p) => p.totalCards);
  const featSeries = telemetry.map((p) => p.runningFeatures);
  const pendSeries = telemetry.map((p) => p.pendingCount);
  // Without the config file there is nothing to compare: "in sync" would be a guess.
  const pendingUnknown = ctx.pendingStatus === "unreadable" || ctx.pendingStatus === "missing";
  const sigSeries = telemetry.map((p) => p.signalsCount);

  const kpiGrid = el(doc, "section", { className: "pb-kpi-grid", "aria-label": t("navOverview") },
    el(doc, "article", { className: "pb-kpi" },
      el(doc, "div", { className: "pb-kpi-head" },
        el(doc, "span", { className: "pb-kpi-label", text: t("kpiHealth") }),
        renderHelpTip(doc, { label: t("kpiHealth"), body: t("helpKpiHealth"), effect: t("effectReadOnly"), t }),
      ),
      el(doc, "div", { className: "pb-row", style: { marginTop: "4px" } }, renderBadge(doc, health.status || "unavailable", lang)),
      el(doc, "span", { className: "pb-kpi-sub", text: t("kpiObserved", { age: formatRelativeAge(health.observedAt, nowMs, lang) }) }),
    ),
    el(doc, "article", { className: "pb-kpi" },
      el(doc, "div", { className: "pb-kpi-head" },
        el(doc, "span", { className: "pb-kpi-label", text: t("kpiCards") }),
        renderHelpTip(doc, { label: t("kpiCards"), body: t("helpKpiCards"), effect: t("effectReadOnly"), t }),
      ),
      el(doc, "div", { className: "pb-kpi-main" },
        el(doc, "span", { className: "pb-kpi-value", text: formatNumber(totalCards, lang) }),
        renderSparkline(doc, { values: cardsSeries.length ? cardsSeries : [totalCards], tone: "accent", ariaLabel: t("kpiCards") }),
      ),
      el(doc, "span", { className: "pb-kpi-sub", text: t("kpiAgentsTracked", { n: byAgent.length }) }),
    ),
    el(doc, "article", { className: "pb-kpi" },
      el(doc, "div", { className: "pb-kpi-head" },
        el(doc, "span", { className: "pb-kpi-label", text: t("kpiStorage") }),
        renderHelpTip(doc, { label: t("kpiStorage"), body: t("helpKpiStorage"), effect: t("effectReadOnly"), align: "right", t }),
      ),
      el(doc, "span", { className: "pb-kpi-value", text: formatBytes(health.storage?.bytes, lang) }),
      el(doc, "span", { className: "pb-kpi-sub", text: health.storage?.complete === true ? t("kpiCompleteScan") : t("kpiLowerBound") }),
    ),
    el(doc, "article", { className: "pb-kpi" },
      el(doc, "div", { className: "pb-kpi-head" },
        el(doc, "span", { className: "pb-kpi-label", text: t("kpiFeatures") }),
        renderHelpTip(doc, { label: t("kpiFeatures"), body: t("helpKpiFeatures"), effect: t("effectReadOnly"), t }),
      ),
      el(doc, "div", { className: "pb-kpi-main" },
        el(doc, "span", { className: "pb-kpi-value", text: `${runningFeat} / ${featureCards.length}` }),
        renderSparkline(doc, { values: featSeries.length ? featSeries : [runningFeat], tone: "ok", ariaLabel: t("kpiFeatures") }),
      ),
      el(doc, "span", { className: "pb-kpi-sub", text: t("kpiFeaturesDetail", { blocked: blockedFeat, off: offFeat }) }),
    ),
    el(doc, "article", { className: "pb-kpi" },
      el(doc, "div", { className: "pb-kpi-head" },
        el(doc, "span", { className: "pb-kpi-label", text: t("kpiPending") }),
        renderHelpTip(doc, { label: t("kpiPending"), body: t("helpKpiPending"), effect: t("effectReload"), t }),
      ),
      el(doc, "div", { className: "pb-kpi-main" },
        el(doc, "span", { className: "pb-kpi-value", text: pendingUnknown ? "—" : formatNumber(ctx.pendingIds.length, lang) }),
        renderSparkline(doc, { values: pendSeries.length ? pendSeries : [pendingUnknown ? null : ctx.pendingIds.length], tone: ctx.pendingIds.length ? "warn" : "info", ariaLabel: t("kpiPending") }),
      ),
      el(doc, "span", { className: "pb-kpi-sub", text: pendingUnknown ? t("kpiPendingUnknown") : ctx.pendingIds.length ? t("kpiAwaitingReload") : t("kpiSynced") }),
    ),
    el(doc, "article", { className: "pb-kpi" },
      el(doc, "div", { className: "pb-kpi-head" },
        el(doc, "span", { className: "pb-kpi-label", text: t("kpiErrors") }),
        renderHelpTip(doc, { label: t("kpiErrors"), body: t("helpKpiErrors"), effect: t("effectReadOnly"), align: "right", t }),
      ),
      el(doc, "div", { className: "pb-kpi-main" },
        el(doc, "span", { className: "pb-kpi-value", text: formatNumber(totalSignals, lang) }),
        renderSparkline(doc, { values: sigSeries.length ? sigSeries : [totalSignals], tone: totalSignals > 0 ? "danger" : gwUnknown ? "warn" : "ok", ariaLabel: t("kpiErrors") }),
      ),
      el(doc, "span", { className: "pb-kpi-sub", text: gwUnknown ? t("kpiLogUnknown", { n: llmFailCount }) : totalSignals === 0 ? t("kpiAllClear") : `LLM ${llmFailCount} · GW ${gwSignalCount}` }),
    ),
  );

  // Full-width Interactive Memory Pipeline Architecture Panel
  const pipelinePanel = el(doc, "section", { className: "pb-panel", "data-chart-panel": "pipeline" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
          t("chartPipelineTitle"),
          renderHelpTip(doc, { label: t("chartPipelineTitle"), body: t("helpPipeline"), effect: t("effectReadOnly"), t }),
        ),
        el(doc, "p", { className: "pb-panel-desc", text: t("chartPipelineDesc") }),
      ),
    ),
    renderPipelineDiagram(doc, {
      status,
      featureCards,
      settingsByCard: ctx.settingsByCard,
      pendingSet: ctx.pendingSet,
      t,
      lang,
      onNodeClick: (target) => {
        if (!target) return;
        if (target.scrollToPartitions) {
          doc.querySelector?.('[data-partitions-panel="true"]')?.scrollIntoView?.({ behavior: "smooth", block: "start" });
          return;
        }
        navigateTab(target.tab, target);
      },
    }),
  );

  // Desktop 2-Column Bento Row: Feature Status Donut + Top Agent Partitions Chart
  const bentoChartsRow = el(doc, "div", { className: "pb-bento-2" },
    el(doc, "section", { className: "pb-panel", "data-chart-panel": "donut" },
      el(doc, "div", { className: "pb-panel-head" },
        el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
          t("chartDonutTitle"),
          renderHelpTip(doc, { label: t("chartDonutTitle"), body: t("helpDonut"), effect: t("effectReadOnly"), t }),
        ),
      ),
      renderFeatureDonut(doc, {
        featureCards,
        settingsByCard: ctx.settingsByCard,
        pendingSet: ctx.pendingSet,
        t,
        onSelectFilter: (filterId) => navigateTab("features", { filter: filterId, cat: "all", q: "" }),
      }),
    ),
    el(doc, "section", { className: "pb-panel", "data-chart-panel": "partitions-bar" },
      el(doc, "div", { className: "pb-panel-head" },
        el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
          t("chartPartitionsTitle"),
          renderHelpTip(doc, { label: t("chartPartitionsTitle"), body: t("helpPartitionsChart"), effect: t("effectReadOnly"), align: "right", t }),
        ),
      ),
      renderPartitionBarChart(doc, {
        byAgent,
        gcAgents: gc.agents || [],
        storageComplete: health.storage?.complete === true,
        metric: state.partitionChartMetric || "cards",
        selectedQuery: state.partitionQuery || "",
        onMetricChange: (m) => setState({ partitionChartMetric: m }),
        onSelectAgent: (agentId) => {
          const same = (state.partitionQuery || "").trim().toLowerCase() === agentId.toLowerCase();
          setState({ partitionTab: "agents", partitionQuery: same ? "" : agentId });
        },
        t,
        lang,
      }),
    ),
  );

  // Active Embedding & Reranker summary
  const emb = status.providers?.embedding || {};
  const rr = status.providers?.reranker || null;
  const providerSummary = el(doc, "div", { className: "pb-grid-2" },
    el(doc, "article", { className: "pb-card" },
      el(doc, "div", { className: "pb-card-head" },
        el(doc, "h3", { className: "pb-card-title", text: t("sectionEmbeddingSpace") }),
        el(doc, "button", { type: "button", className: "pb-btn pb-btn-sm pb-btn-ghost", text: t("navEmbeddings"), onClick: () => navigateTab("embeddings") }),
      ),
      el(doc, "dl", { className: "pb-dl" },
        el(doc, "dt", { text: t("lblProvider") }), el(doc, "dd", { text: emb.provider || "—" }),
        el(doc, "dt", { text: t("lblModel") }), el(doc, "dd", { text: emb.model || "—" }),
        el(doc, "dt", { text: t("lblDimensions") }), el(doc, "dd", { className: "pb-num", text: emb.dimensions ?? "—" }),
        el(doc, "dt", { text: t("lblFingerprint") }), el(doc, "dd", null, el(doc, "code", { text: emb.fingerprint || "—" })),
      ),
    ),
    el(doc, "article", { className: "pb-card" },
      el(doc, "div", { className: "pb-card-head" },
        el(doc, "h3", { className: "pb-card-title", text: t("sectionReranking") }),
        el(doc, "button", { type: "button", className: "pb-btn pb-btn-sm pb-btn-ghost", text: t("switchBtn"), onClick: () => navigateTab("features", { q: "Reranker" }) }),
      ),
      rr
        ? el(doc, "dl", { className: "pb-dl" },
            el(doc, "dt", { text: t("lblProvider") }), el(doc, "dd", { text: rr.provider || "—" }),
            el(doc, "dt", { text: t("lblModel") }), el(doc, "dd", { text: rr.model || "—" }),
            rr.revision ? [el(doc, "dt", { text: t("lblRevision") }), el(doc, "dd", null, el(doc, "code", { text: rr.revision }))] : null,
          )
        : el(doc, "p", { className: "pb-muted", text: t("statusDisabled") }),
    ),
  );

  // Health & Gateway Watch
  const llmRows = Array.isArray(watch.llm?.failures) ? watch.llm.failures : [];
  const gwRows = Array.isArray(watch.gateway?.signals) ? watch.gateway.signals : [];
  const healthWatchPanel = el(doc, "section", { className: "pb-panel" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "h2", { className: "pb-panel-title", text: t("sectionHealthWatch") }),
      renderBadge(doc, watch.status || "ready", lang),
    ),
    el(doc, "div", { className: "pb-grid-2" },
      el(doc, "article", { className: "pb-card" },
        el(doc, "div", { className: "pb-card-head" },
          el(doc, "h3", { className: "pb-card-title", text: t("sectionLlmFailures") }),
          renderBadge(doc, watch.llm?.state || "ready", lang),
        ),
        llmRows.length
          ? el(doc, "div", { className: "pb-table-wrap" },
              el(doc, "table", { className: "pb-table" },
                el(doc, "thead", null, el(doc, "tr", null, [t("colFeature"), t("colAgent"), t("colCause"), t("colCount"), t("colLast")].map((h) => el(doc, "th", { text: h })))),
                el(doc, "tbody", null, llmRows.map((row) => el(doc, "tr", null,
                  el(doc, "td", null, el(doc, "code", { text: row.feature || "—" })),
                  el(doc, "td", null, row.agentId ? el(doc, "code", { text: row.agentId }) : "—"),
                  el(doc, "td", { text: localizeLlmFailureHint(row.hint, lang) }),
                  el(doc, "td", { className: "pb-num", text: formatNumber(row.count, lang) }),
                  el(doc, "td", { text: formatRelativeAge(row.lastAt, nowMs, lang) }),
                ))),
              ),
            )
          : el(doc, "div", { className: "pb-empty", text: t("llmFailuresEmpty") }),
      ),
      el(doc, "article", { className: "pb-card" },
        el(doc, "div", { className: "pb-card-head" },
          el(doc, "h3", { className: "pb-card-title", text: t("sectionGatewaySignals") }),
          renderBadge(doc, watch.gateway?.state || "unavailable", lang),
        ),
        watch.gateway?.attempted && !watch.gateway?.readable
          ? el(doc, "div", { className: "pb-banner is-warn", text: t("gatewayLogUnreadable") })
          : null,
        gwRows.length
          ? el(doc, "div", { className: "pb-table-wrap" },
              el(doc, "table", { className: "pb-table" },
                el(doc, "thead", null, el(doc, "tr", null, [t("colSignal"), t("colCount"), t("colLast"), t("colState")].map((h) => el(doc, "th", { text: h })))),
                el(doc, "tbody", null, gwRows.map((row) => el(doc, "tr", null,
                  el(doc, "td", { text: localizeGatewaySignal(row, lang) }),
                  el(doc, "td", { className: "pb-num", text: formatNumber(row.count, lang) }),
                  el(doc, "td", { text: formatRelativeAge(row.lastAt, nowMs, lang) }),
                  el(doc, "td", null, renderBadge(doc, row.state || "unavailable", lang)),
                ))),
              ),
            )
          : el(doc, "div", { className: "pb-empty", text: t("gatewaySignalsEmpty") }),
      ),
    ),
  );

  // Partitions (Searchable, Click-Sortable Columns, Hide 0-card, Inline Compaction + byUser)
  const compaction = controlUi?.compaction || null;
  const activeCompaction = typeof compaction?.active === "string" && compaction.active ? compaction.active : null;
  const partTab = state.partitionTab || "agents";
  const partQuery = (state.partitionQuery || "").trim().toLowerCase();
  const hideZero = state.partitionHideZero === true;
  const sortBy = state.partitionSort || "cards";
  const sortDir = state.partitionSortDir === "asc" ? "asc" : "desc";

  const toggleSort = (col) => {
    if (sortBy === col) {
      setState({ partitionSortDir: sortDir === "desc" ? "asc" : "desc" });
    } else {
      setState({ partitionSort: col, partitionSortDir: col === "name" ? "asc" : "desc" });
    }
  };

  const renderSortTh = (col, label) => {
    const active = sortBy === col;
    const ariaSort = active ? (sortDir === "asc" ? "ascending" : "descending") : "none";
    const arrow = active ? (sortDir === "asc" ? " ▲" : " ▼") : "";
    return el(doc, "th", { "aria-sort": ariaSort },
      el(doc, "button", {
        type: "button",
        className: `pb-sort-btn${active ? " is-active" : ""}`,
        "data-sort-col": col,
        text: `${label}${arrow}`,
        onClick: () => toggleSort(col),
      }),
    );
  };

  const sourceList = partTab === "primary" ? byPrimary
    : partTab === "workspaces" ? byWorkspace
      : partTab === "users" ? byUser : byAgent;
  const enrichedParts = sourceList
    .filter((entry) => {
      if (!entry || typeof entry.id !== "string") return false;
      if (hideZero && entry.cards === 0) return false;
      if (partQuery && !entry.id.toLowerCase().includes(partQuery)) return false;
      return true;
    })
    .map((entry) => {
      const g = partTab === "agents" ? gcByAgent.get(entry.id) : null;
      return {
        ...entry,
        dbSizeMb: typeof g?.dbSizeMb === "number" && Number.isFinite(g.dbSizeMb) ? g.dbSizeMb : null,
        usedPct: Number.isSafeInteger(g?.usedPct) ? g.usedPct : null,
      };
    });

  const dirMul = sortDir === "asc" ? 1 : -1;
  const filteredParts = enrichedParts.slice().sort((a, b) => {
    let cmp = 0;
    if (sortBy === "name") cmp = COLLATOR.compare(a.id, b.id);
    else if (sortBy === "storage") cmp = (a.dbSizeMb ?? -1) - (b.dbSizeMb ?? -1);
    else if (sortBy === "headroom") cmp = (a.usedPct ?? -1) - (b.usedPct ?? -1);
    else cmp = (a.cards ?? -1) - (b.cards ?? -1);
    return cmp !== 0 ? cmp * dirMul : COLLATOR.compare(a.id, b.id);
  });

  const partitionsPanel = el(doc, "section", { className: "pb-panel", "data-partitions-panel": "true" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
        t("sectionPartitions"),
        renderHelpTip(doc, { label: t("sectionPartitions"), body: t("helpPartitionsTable"), effect: t("effectCompaction"), t }),
      ),
      el(doc, "div", { className: "pb-pills" }, [
        ["agents", t("partitionsTabAgents", { n: byAgent.length })],
        ["primary", t("partitionsTabPrimary", { n: byPrimary.length })],
        ["workspaces", t("partitionsTabWorkspaces", { n: byWorkspace.length })],
        ["users", t("partitionsTabUsers", { n: byUser.length })],
      ].map(([id, label]) => el(doc, "button", {
        type: "button",
        className: `pb-pill${partTab === id ? " is-active" : ""}`,
        text: label,
        onClick: () => setState({ partitionTab: id }),
      }))),
    ),
    el(doc, "div", { className: "pb-toolbar" },
      el(doc, "input", {
        type: "search",
        className: "pb-input",
        style: { maxWidth: "280px" },
        placeholder: t("partitionsSearch"),
        value: state.partitionQuery || "",
        onInput: (e) => setState({ partitionQuery: e.target.value }, { preserveFocusKey: "partition-search" }),
        "data-focus-key": "partition-search",
      }),
      el(doc, "div", { className: "pb-row" },
        el(doc, "label", { className: "pb-checkbox-label" },
          el(doc, "input", {
            type: "checkbox",
            checked: hideZero,
            onChange: (e) => setState({ partitionHideZero: e.target.checked }),
          }),
          t("partitionsHideZero"),
        ),
        renderSegmented(doc, {
          ariaLabel: t("ariaSortPartitions"),
          value: sortBy,
          options: [
            { value: "cards", label: t("partitionsSortCards") },
            { value: "name", label: t("partitionsSortName") },
          ],
          onChange: (val) => setState({ partitionSort: val, partitionSortDir: val === "name" ? "asc" : "desc" }),
        }),
      ),
    ),
    filteredParts.length
      ? el(doc, "div", { className: "pb-table-wrap" },
          el(doc, "table", { className: "pb-table" },
            el(doc, "thead", null, el(doc, "tr", null,
              renderSortTh("name", t("colPartition")),
              renderSortTh("cards", t("colCards")),
              partTab === "agents" ? renderSortTh("storage", t("colStorage")) : null,
              partTab === "agents" ? renderSortTh("headroom", t("colHeadroom")) : null,
              partTab === "agents" ? el(doc, "th", { text: t("colMaintenance") }) : null,
            )),
            el(doc, "tbody", null, filteredParts.map((entry) => {
              const cState = compaction?.byPartition?.[entry.id] || null;
              const isRunning = cState?.status === "running" || activeCompaction === entry.id;
              const busyKey = `compact:${entry.id}`;
              const canCompact = partTab === "agents" && canWriteAll && PARTITION_ID_RE.test(entry.id);
              const hrTone = entry.usedPct === null ? "" : entry.usedPct >= 90 ? "is-danger" : entry.usedPct >= 70 ? "is-warn" : "is-ok";
              return el(doc, "tr", null,
                el(doc, "td", null, el(doc, "code", { text: entry.id })),
                el(doc, "td", { className: "pb-num", text: entry.cards === null ? t("statusUnavailable") : formatNumber(entry.cards, lang) }),
                partTab === "agents"
                  ? el(doc, "td", { className: "pb-num", text: entry.dbSizeMb !== null ? `${entry.dbSizeMb.toFixed(1)} MB` : "—" })
                  : null,
                partTab === "agents"
                  ? el(doc, "td", { style: { minWidth: "110px" } }, entry.usedPct === null
                      ? "—"
                      : el(doc, "div", { className: "pb-row" },
                          el(doc, "div", { style: { flex: "1 1 56px" } }, renderProgress(doc, entry.usedPct, 100, hrTone)),
                          el(doc, "span", { className: "pb-num pb-text-sm", text: `${entry.usedPct}%` }),
                        ))
                  : null,
                partTab === "agents"
                  ? el(doc, "td", null, el(doc, "div", { className: "pb-row" },
                      canCompact
                        ? el(doc, "button", {
                            type: "button",
                            className: "pb-btn pb-btn-sm",
                            disabled: Boolean(activeCompaction || busyKeys.has(busyKey)),
                            text: isRunning ? t("partitionsCompacting") : t("partitionsCompact"),
                            onClick: () => runAction(busyKey, "compaction.start", { partition: entry.id }),
                          })
                        : null,
                      cState?.status === "done"
                        ? renderBadge(doc, "complete", lang, cState.summary || t("partitionsCompacted"))
                        : cState?.status === "failed"
                          ? renderBadge(doc, "failed", lang, t("partitionsCompactionFailed"))
                          : isRunning
                            ? renderBadge(doc, "running", lang, t("partitionsCompacting"))
                            : null,
                    ))
                  : null,
              );
            })),
          ),
        )
      : el(doc, "div", { className: "pb-empty", text: t("partitionsEmpty") }),
    (partTab === "workspaces" || partTab === "users") && filteredParts.length > 0 && filteredParts.every((p) => p.cards === 0)
      ? el(doc, "p", { className: "pb-muted", text: t("partitionsZeroHint") })
      : null,
  );

  // Capacity & Runtime panel (with Radial Headroom Gauges)
  const runtimeRows = Array.isArray(ops.runtime) ? ops.runtime : [];
  const gcLast = gc.lastRun || null;
  const gcSummaryText = gcLast?.at
    ? t("gcLastRun", {
        age: formatRelativeAge(gcLast.at, nowMs, lang),
        archived: formatNumber(gcLast.totalArchived, lang),
        skipped: formatNumber(gcLast.totalSkipped, lang),
        agents: formatNumber(gcLast.agentsChecked, lang),
        runs: formatNumber(gcLast.runs, lang),
      })
    : t("gcNoRun");

  const capacityPanel = el(doc, "section", { className: "pb-panel", "data-chart-panel": "gauges" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
          t("sectionCapacity"),
          renderHelpTip(doc, { label: t("chartGaugesTitle"), body: t("helpGauges"), effect: t("effectReadOnly"), t }),
        ),
        el(doc, "p", { className: "pb-panel-desc", text: gcSummaryText }),
      ),
      renderBadge(doc, gc.enabled === false ? "disabled" : "enabled", lang),
    ),
    renderCapacityGauges(doc, { gc, pressure, t, lang }),
    (gc.minMemoryStrength !== null && gc.minMemoryStrength !== undefined) || (gc.maxDbSizeMb !== null && gc.maxDbSizeMb !== undefined)
      ? el(doc, "div", { className: "pb-muted", text: t("gcPolicyMeta", {
          strength: gc.minMemoryStrength ?? "—",
          sizeMb: gc.maxDbSizeMb ? `${gc.maxDbSizeMb} MB` : "—",
        }) })
      : null,
    Array.isArray(gc.agents) && gc.agents.length
      ? el(doc, "div", { className: "pb-table-wrap" },
          el(doc, "table", { className: "pb-table" },
            el(doc, "thead", null, el(doc, "tr", null, [t("colAgent"), t("colCards"), t("colCap"), t("colUsed"), t("colDbSize"), t("colActiveAtGc"), t("colArchived")].map((h) => el(doc, "th", { text: h })))),
            el(doc, "tbody", null, gc.agents.map((row) => {
              const pct = Number.isSafeInteger(row.usedPct) ? row.usedPct : null;
              const tone = pct === null ? "" : pct >= 90 ? "is-danger" : pct >= 70 ? "is-warn" : "is-ok";
              return el(doc, "tr", null,
                el(doc, "td", null, el(doc, "code", { text: row.id })),
                el(doc, "td", { className: "pb-num", text: formatNumber(row.cards, lang) }),
                el(doc, "td", { className: "pb-num", text: gc.maxMemoryCount ? formatNumber(gc.maxMemoryCount, lang) : "—" }),
                el(doc, "td", { style: { minWidth: "140px" } }, pct === null ? "—" : el(doc, "div", { className: "pb-row" },
                  el(doc, "div", { style: { flex: "1 1 70px" } }, renderProgress(doc, pct, 100, tone)),
                  el(doc, "span", { className: "pb-num pb-text-sm", text: `${pct}%` }),
                )),
                el(doc, "td", { className: "pb-num", text: typeof row.dbSizeMb === "number" ? `${row.dbSizeMb.toFixed(1)} MB` : "—" }),
                el(doc, "td", { className: "pb-num", text: row.activeAtGc === null ? "—" : formatNumber(row.activeAtGc, lang) }),
                el(doc, "td", { className: "pb-num", text: row.archivedLastRun === null ? "—" : formatNumber(row.archivedLastRun, lang) }),
              );
            })),
          ),
        )
      : el(doc, "div", { className: "pb-empty", text: t("gcNoCap") }),
    el(doc, "div", { className: "pb-grid-2" },
      el(doc, "article", { className: "pb-card" },
        el(doc, "div", { className: "pb-card-head" },
          el(doc, "h3", { className: "pb-card-title", text: t("sectionPressure") }),
          pressure ? renderBadge(doc, pressure.level === "ok" ? "ready" : pressure.level === "warning" ? "degraded" : pressure.level === "critical" ? "failed" : "unavailable", lang) : null,
        ),
        pressure
          ? el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "10px" } },
              pressure.criticalBytes ? renderProgress(doc, pressure.rssBytes, pressure.criticalBytes, pressure.level === "critical" ? "is-danger" : pressure.level === "warning" ? "is-warn" : "is-ok") : null,
              el(doc, "dl", { className: "pb-dl" },
                el(doc, "dt", { text: "RSS" }), el(doc, "dd", { className: "pb-num", text: formatBytes(pressure.rssBytes, lang) }),
                el(doc, "dt", { text: t("lblHeapUsed") }), el(doc, "dd", { className: "pb-num", text: formatBytes(pressure.heapUsedBytes, lang) }),
                el(doc, "dt", { text: t("lblWarning") }), el(doc, "dd", { className: "pb-num", text: formatBytes(pressure.warningBytes, lang) }),
                el(doc, "dt", { text: t("lblCritical") }), el(doc, "dd", { className: "pb-num", text: formatBytes(pressure.criticalBytes, lang) }),
                el(doc, "dt", { text: t("lblGate") }), el(doc, "dd", { text: pressure.gateEnabled === false ? t("pressureGateOff") : t("pressureGateOn") }),
              ),
            )
          : el(doc, "div", { className: "pb-empty", text: t("statusUnavailable") }),
      ),
      el(doc, "article", { className: "pb-card" },
        el(doc, "div", { className: "pb-card-head" },
          el(doc, "h3", { className: "pb-card-title", text: t("sectionRuntimeLimits") }),
          el(doc, "button", { type: "button", className: "pb-btn pb-btn-sm pb-btn-ghost", text: t("catRuntime"), onClick: () => navigateTab("features", { cat: "runtime" }) }),
        ),
        runtimeRows.length
          ? el(doc, "dl", { className: "pb-dl" }, runtimeRows.flatMap((row) => {
              const locOp = localizeOpsRuntime(row, lang);
              const valText = typeof row.value === "boolean"
                ? (row.value ? t("on") : t("off"))
                : (row.value === null || row.value === undefined
                  ? "—"
                  : `${formatNumber(row.value, lang) === "—" ? localizeValueLabel(null, row.value, lang, t) : formatNumber(row.value, lang)}${locOp.unit ? ` ${locOp.unit}` : ""}`);
              return [
                el(doc, "dt", { text: locOp.label }),
                el(doc, "dd", { className: "pb-num", text: valText }),
              ];
            }))
          : el(doc, "div", { className: "pb-empty", text: t("statusUnavailable") }),
      ),
    ),
  );

  // Namespaces compact panel
  const nsRows = Array.isArray(health.namespaces) ? health.namespaces : [];
  const nsPanel = el(doc, "section", { className: "pb-panel" },
    el(doc, "h2", { className: "pb-panel-title", text: t("sectionNamespaces") }),
    nsRows.length
      ? el(doc, "div", { className: "pb-table-wrap" },
          el(doc, "table", { className: "pb-table" },
            el(doc, "thead", null, el(doc, "tr", null, [t("colNamespace"), t("lblDimensions"), t("colCards")].map((h) => el(doc, "th", { text: h })))),
            el(doc, "tbody", null, nsRows.map((ns) => el(doc, "tr", null,
              el(doc, "td", null, el(doc, "code", { text: ns.id })),
              el(doc, "td", { className: "pb-num", text: formatNumber(ns.dimensions, lang) }),
              el(doc, "td", { className: "pb-num", text: formatNumber(ns.rows, lang) }),
            ))),
          ),
        )
      : el(doc, "div", { className: "pb-empty", text: t("statusUnavailable") }),
  );

  return el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "18px" } },
    renderSkillDefaultBanner(doc, ctx, status.skillWorkshop),
    kpiGrid,
    renderExperienceSummary(doc, ctx),
    pipelinePanel,
    bentoChartsRow,
    providerSummary,
    capacityPanel,
    partitionsPanel,
    healthWatchPanel,
    nsPanel,
  );
}

/* --------------------------------------------------------------------------
 * VIEW 2: Features & Switches
 * -------------------------------------------------------------------------- */
function renderCaptureInlineControls(doc, ctx) {
  const { status, t, lang, pendingSet, canWriteAll, busyKeys, runAction, confirmAction } = ctx;
  const cc = status.captureChunking || {};
  const activeMode = cc.mode || "beides";
  const keyPresent = cc.jevKey === true;
  const keySource = cc.jevKeySource || "missing";
  const busyKey = "capture.chunking";

  const keyInput = keepDraft(ctx, "jevKey", el(doc, "input", {
    type: "password",
    className: "pb-input",
    autocomplete: "new-password",
    maxlength: "1024",
    placeholder: t("jevKeyPlaceholder"),
    disabled: !canWriteAll || busyKeys.has("jevKey"),
    "aria-label": t("jevKeyTitle"),
  }));

  const submitKey = () => {
    const val = keyInput.value;
    if (!val.trim()) return;
    runAction("jevKey", "capture.jevKey.save", { api_key: val });
  };
  keyInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); submitKey(); } });

  return el(doc, "div", { className: "pb-settings-list" },
    el(doc, "div", { className: "pb-setting-row" },
      el(doc, "div", { className: "pb-setting-label" },
        t("storageModeTitle"),
        renderHelpTip(doc, { label: t("storageModeTitle"), body: t("helpCaptureChunking"), effect: t("effectReload"), t }),
        pendingSet.has("capture.chunking") ? el(doc, "span", { className: "pb-pending-chip", text: t("pendingBadge") }) : null,
      ),
      el(doc, "div", { className: "pb-setting-help", text: t("storageModeHint") }),
      activeMode === "automatisch" && !keyPresent
        ? el(doc, "div", { className: "pb-banner is-warn", text: t("jevNoKeyWarning") })
        : null,
      el(doc, "ul", { className: "pb-choice-list" }, FALLBACK_CAPTURE_CHUNKING.map((choice) => {
        const isCurrent = choice.id === activeMode;
        const locChoice = localizeChunkingChoice(choice, lang);
        return el(doc, "li", { className: `pb-choice-item${isCurrent ? " is-current" : ""}` },
          el(doc, "div", { style: { flex: "1 1 200px" } },
            el(doc, "div", { className: "pb-setting-label", text: locChoice.label }),
            el(doc, "div", { className: "pb-setting-help", text: locChoice.detail }),
          ),
          isCurrent
            ? renderBadge(doc, "current", lang)
            : el(doc, "button", {
                type: "button",
                className: "pb-btn pb-btn-sm",
                disabled: !canWriteAll || busyKeys.has(busyKey),
                text: busyKeys.has(busyKey) ? t("saving") : t("switchBtn"),
                onClick: () => runAction(busyKey, "capture.chunking", { choice: choice.id }),
              }),
        );
      })),
    ),
    el(doc, "div", { className: "pb-setting-row", style: { paddingTop: "8px", borderTop: "1px dashed var(--pb-border)" } },
      el(doc, "div", { className: "pb-setting-inline" },
        el(doc, "div", { className: "pb-setting-label" },
          t("jevKeyTitle"),
          renderHelpTip(doc, { label: t("jevKeyTitle"), body: t("helpJevKey"), effect: t("effectReload"), t }),
          pendingSet.has("capture.jevKey") ? el(doc, "span", { className: "pb-pending-chip", text: t("pendingBadge") }) : null,
        ),
        renderBadge(doc, keyPresent ? "configured" : "missing", lang, keyPresent ? t("jevKeyConfigured") : t("jevKeyMissing")),
      ),
      keyPresent
        ? el(doc, "div", { className: "pb-muted", text: keySource === "config" ? t("jevKeySourceConfig") : t("jevKeySourceEnv") })
        : null,
      el(doc, "div", { className: "pb-setting-help", text: t("jevKeyHint") }),
      canWriteAll
        ? el(doc, "div", { className: "pb-setting-control", style: { flexWrap: "wrap" } },
            keyInput,
            el(doc, "button", {
              type: "button",
              className: "pb-btn pb-btn-sm pb-btn-primary",
              disabled: busyKeys.has("jevKey"),
              text: t("jevKeySave"),
              onClick: submitKey,
            }),
            keySource === "config"
              ? el(doc, "button", {
                  type: "button",
                  className: "pb-btn pb-btn-sm pb-btn-danger",
                  disabled: busyKeys.has("jevKey"),
                  text: t("jevKeyRemove"),
                  onClick: () => confirmAction({
                    title: t("jevKeyConfirmRemoveTitle"),
                    body: t("jevKeyConfirmRemoveBody"),
                    danger: true,
                    onConfirm: () => runAction("jevKey", "capture.jevKey.remove", {}),
                  }),
                })
              : null,
          )
        : null,
    ),
  );
}

function renderRerankerInlineControls(doc, ctx) {
  const { status, controlUi, state, setState, t, lang, pendingSet, canWriteReranker, canAdminAll, busyKeys, runAction, confirmAction } = ctx;
  const choices = Array.isArray(controlUi?.rerankerChoices) && controlUi.rerankerChoices.length
    ? controlUi.rerankerChoices
    : FALLBACK_RERANKER_CHOICES;
  const rr = status.providers?.reranker || null;
  const keysMap = controlUi?.rerankerKeys || {};
  const hasKeyFor = (provider) => {
    if (typeof keysMap === "boolean") return keysMap;
    if (keysMap && typeof keysMap === "object" && Object.hasOwn(keysMap, provider)) return keysMap[provider] === true;
    return status.credentials?.reranker?.status === "configured";
  };

  const activeId = (() => {
    if (!rr?.provider) return "disabled";
    const found = choices.find((c) => c.provider === rr.provider && (!c.model || c.model === rr.model));
    return found ? found.id : rr.provider;
  })();

  const remoteUrl = el(doc, "input", {
    type: "url",
    className: "pb-input",
    placeholder: "https://rerank.example.com/v1/rerank",
    value: state.rerankerBaseUrl || "",
    disabled: !canAdminAll,
    onInput: (e) => setState({ rerankerBaseUrl: e.target.value }, { silent: true }),
  });
  const remoteProtocol = el(doc, "select", {
    className: "pb-select",
    disabled: !canAdminAll,
    onChange: (e) => setState({ rerankerProtocol: e.target.value }, { silent: true }),
  }, ["", "cohere", "jina", "voyage", "tei"].map((p) => el(doc, "option", { value: p, selected: (state.rerankerProtocol || "") === p, text: p || t("rerankerProtocolKeep") })));
  const remoteModel = el(doc, "input", {
    type: "text",
    className: "pb-input",
    placeholder: "reranker-model-id",
    value: state.rerankerModel || "",
    disabled: !canWriteReranker,
    onInput: (e) => setState({ rerankerModel: e.target.value }, { silent: true }),
  });

  const busyKey = "reranker.set";
  const showCustomModelOrEndpoint = canWriteReranker;
  return el(doc, "div", { className: "pb-settings-list" },
    el(doc, "div", { className: "pb-setting-label" },
      t("rerankerTitle"),
      renderHelpTip(doc, { label: t("rerankerTitle"), body: t("helpReranker"), effect: t("effectReload"), t }),
      pendingSet.has("reranker") ? el(doc, "span", { className: "pb-pending-chip", text: t("pendingBadge") }) : null,
    ),
    el(doc, "ul", { className: "pb-choice-list" }, choices.map((choice) => {
      const isCurrent = choice.id === activeId;
      const needsKey = choice.needsKey === true && !hasKeyFor(choice.provider);
      const isHostedOrRemote = choice.id === "remote" || choice.id === "cohere" || choice.id === "jina" || choice.id === "voyage";
      const locRr = localizeRerankerChoice(choice, lang);
      return el(doc, "li", { className: `pb-choice-item${isCurrent ? " is-current" : ""}` },
        el(doc, "div", { style: { flex: "1 1 200px" } },
          el(doc, "div", { className: "pb-setting-label", text: locRr.label }),
          el(doc, "div", { className: "pb-setting-help", text: locRr.detail }),
          needsKey ? el(doc, "div", { className: "pb-muted", style: { color: "var(--pb-warn)" }, text: t(keysMap.storedKey === "unclear" ? "rerankerKeyUnclear" : "rerankerNeedsKey") }) : null,
          choice.id === "remote" && !canAdminAll ? el(doc, "div", { className: "pb-muted", "data-admin-required": "true", text: t("rerankerRemoteAdminOnly") }) : null,
        ),
        isCurrent
          ? renderBadge(doc, "current", lang)
          : el(doc, "button", {
              type: "button",
              className: "pb-btn pb-btn-sm",
              disabled: !canWriteReranker || needsKey || busyKeys.has(busyKey) || (choice.id === "remote" && !canAdminAll),
              text: busyKeys.has(busyKey) ? t("saving") : t("switchBtn"),
              onClick: () => {
                const payload = { choice: choice.id };
                if (choice.id === "remote") {
                  if (remoteUrl.value.trim()) payload.baseUrl = remoteUrl.value.trim();
                  if (remoteProtocol.value) payload.protocol = remoteProtocol.value;
                }
                if (isHostedOrRemote && remoteModel.value.trim()) {
                  payload.model = remoteModel.value.trim();
                }
                const send = async (extra = {}) => {
                  const res = await runAction(busyKey, "reranker.set", { ...payload, ...extra });
                  // The server refuses a switch that would delete a stored key; only a confirmed one goes through.
                  if (res?.code === "denied_key_replace" || res?.code === "denied_key_unclear") {
                    confirmAction({
                      title: t("rerankerReplaceKeyTitle"), body: localizeRpcResult(res, lang), danger: true,
                      onConfirm: () => send({ replace_key: "yes" }),
                    });
                  }
                };
                send();
              },
            }),
      );
    })),
    showCustomModelOrEndpoint
      ? el(doc, "details", { className: "pb-adv-drawer" },
          el(doc, "summary", { text: t("rerankerCustomEndpoint") }),
          el(doc, "div", { className: "pb-adv-body" },
            canAdminAll
              ? el(doc, "div", { className: "pb-setting-row" }, el(doc, "span", { className: "pb-setting-label", text: t("rerankerBaseUrl") }), remoteUrl)
              : el(doc, "div", { className: "pb-setting-help", "data-admin-required": "true", text: t("rerankerRemoteAdminOnly") }),
            canAdminAll
              ? el(doc, "div", { className: "pb-setting-row" }, el(doc, "span", { className: "pb-setting-label", text: t("rerankerProtocol") }), remoteProtocol)
              : null,
            el(doc, "div", { className: "pb-setting-row" }, el(doc, "span", { className: "pb-setting-label", text: t("rerankerModel") }), remoteModel),
          ),
        )
      : null,
  );
}

export function renderFeaturesView(doc, ctx) {
  const { status, state, setState, t, lang, pendingSet, featureCards, settingsByCard } = ctx;
  const activeCat = state.featureCategory || "all";
  const activeFilter = state.featureFilter || "all";
  const query = (state.featureQuery || "").trim().toLowerCase();

  const catLabels = {
    all: t("catAll"),
    core: t("catCore"),
    recall: t("catRecall"),
    emotion: t("catEmotion"),
    consolidation: t("catConsolidation"),
    obsidian: t("catObsidian"),
    runtime: t("catRuntime"),
  };

  let runningCount = 0;
  let blockedCount = 0;
  let offCount = 0;
  for (const card of featureCards) {
    if (card.effective === true) runningCount += 1;
    else if (card.configured === true) blockedCount += 1;
    else offCount += 1;
  }

  const filtered = featureCards.filter((card) => {
    const cat = card.category || FALLBACK_CARD_CATEGORY[card.id] || "runtime";
    if (activeCat !== "all" && cat !== activeCat) return false;
    const cardState = card.effective === true ? "running" : card.configured === true ? "blocked" : "off";
    const cardSettings = settingsByCard.get(card.id) || [];
    const hasPending = cardSettings.some((s) => pendingSet.has(s.id))
      || (card.id === "capture" && (pendingSet.has("capture.chunking") || pendingSet.has("capture.jevKey")))
      || (card.id === "reranker" && pendingSet.has("reranker"))
      || (card.id === "embedding" && (pendingSet.has("embedding.profile") || pendingSet.has("modelPreparation.profile")));
    if (activeFilter === "running" && cardState !== "running") return false;
    if (activeFilter === "blocked" && cardState !== "blocked") return false;
    if (activeFilter === "off" && cardState !== "off") return false;
    if (activeFilter === "pending" && !hasPending) return false;
    if (query) {
      const locCard = localizeCard(card, lang);
      const hay = [
        card.id, card.label, card.purpose || "", locCard.label, locCard.purpose, cat,
        ...cardSettings.map((s) => {
          const ls = localizeSetting(s, lang);
          return `${s.id} ${s.label || ""} ${s.help || s.hint || ""} ${ls.label} ${ls.help}`;
        }),
      ].join(" ").toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const toolbar = el(doc, "section", { className: "pb-panel" },
    el(doc, "div", { className: "pb-pills", role: "tablist", "aria-label": t("ariaFeatureCategories") },
      CATEGORY_IDS.map((cat) => el(doc, "button", {
        type: "button",
        role: "tab",
        "aria-selected": activeCat === cat ? "true" : "false",
        className: `pb-pill${activeCat === cat ? " is-active" : ""}`,
        text: catLabels[cat],
        onClick: () => setState({ featureCategory: cat }),
      })),
    ),
    el(doc, "div", { className: "pb-toolbar" },
      el(doc, "input", {
        type: "search",
        className: "pb-input",
        style: { maxWidth: "320px" },
        placeholder: t("featuresSearch"),
        value: state.featureQuery || "",
        "data-focus-key": "features-search",
        onInput: (e) => setState({ featureQuery: e.target.value }, { preserveFocusKey: "features-search" }),
      }),
      el(doc, "div", { className: "pb-pills" }, [
        ["all", t("filterAll")],
        ["running", t("filterRunning")],
        ["blocked", t("filterBlocked")],
        ["off", t("filterOff")],
        ["pending", t("filterPending")],
      ].map(([id, label]) => el(doc, "button", {
        type: "button",
        className: `pb-pill${activeFilter === id ? " is-active" : ""}`,
        text: label,
        onClick: () => setState({ featureFilter: id }),
      }))),
    ),
    el(doc, "div", { className: "pb-muted pb-num", text: t("featuresCount", { shown: filtered.length, total: featureCards.length, running: runningCount, blocked: blockedCount, off: offCount }) }),
  );

  const grid = filtered.length
    ? el(doc, "div", { className: "pb-grid-2" }, filtered.map((card) => {
        const badgeState = card.effective === true ? "enabled" : card.configured === true ? "degraded" : "disabled";
        const allSettings = settingsByCard.get(card.id) || [];
        const primary = allSettings.filter((s) => s.tier !== "advanced");
        const advanced = allSettings.filter((s) => s.tier === "advanced");
        const drawerKey = `adv:${card.id}`;
        const drawerOpen = state.openDrawers.has(drawerKey) || (query.length > 0 && advanced.some((s) => {
          const ls = localizeSetting(s, lang);
          return `${s.id} ${s.label || ""} ${ls.label}`.toLowerCase().includes(query);
        }));
        const locCard = localizeCard(card, lang);

        return el(doc, "article", { className: "pb-card", "data-card-id": card.id },
          el(doc, "div", { className: "pb-card-head" },
            el(doc, "div", null,
              el(doc, "h3", { className: "pb-card-title pb-title-with-help" },
                locCard.label || card.label || card.id,
                locCard.purpose
                  ? renderHelpTip(doc, {
                      label: locCard.label || card.label || card.id,
                      body: locCard.purpose,
                      effect: t("effectReload"),
                      t,
                    })
                  : null,
              ),
              locCard.purpose ? el(doc, "div", { className: "pb-setting-help", text: locCard.purpose }) : null,
            ),
            renderBadge(doc, badgeState, lang),
          ),
          card.reason
            ? el(doc, "div", { className: "pb-text-sm" }, `${t("blockedBy")}: `, el(doc, "code", { text: localizeFeatureReason(card.reason, lang) }))
            : null,
          Array.isArray(card.dependencies) && card.dependencies.length
            ? el(doc, "div", { className: "pb-muted" }, `${t("dependsOn")}: `, ...card.dependencies.flatMap((d, idx) => [idx ? " " : null, el(doc, "code", { text: localizeDependency(d, lang) })]))
            : null,
          primary.length
            ? el(doc, "div", { className: "pb-settings-list" }, primary.map((s) => renderSettingControl(doc, s, ctx)))
            : null,
          card.id === "capture" ? renderCaptureInlineControls(doc, ctx) : null,
          card.id === "reranker" ? renderRerankerInlineControls(doc, ctx) : null,
          advanced.length
            ? el(doc, "details", {
                className: "pb-adv-drawer",
                open: drawerOpen,
                onToggle: (e) => {
                  if (e.target.open) state.openDrawers.add(drawerKey);
                  else state.openDrawers.delete(drawerKey);
                },
              },
                el(doc, "summary", { text: t("advancedSettings", { n: advanced.length }) }),
                el(doc, "div", { className: "pb-adv-body" }, advanced.map((s) => renderSettingControl(doc, s, ctx))),
              )
            : null,
        );
      }))
    : el(doc, "div", { className: "pb-empty", text: t("featuresEmpty") });

  // Supersession Recall table
  const sup = status.supersessionRecall || null;
  let supPanel = null;
  if (sup?.total && Array.isArray(sup.byAgent)) {
    const sq = (state.supersessionQuery || "").trim().toLowerCase();
    const showBackfill = sup.byAgent.some((r) => r?.backfill);
    const rows = sup.byAgent.filter((r) => !sq || String(r.agentId || "").toLowerCase().includes(sq));
    const safeFixed = (n, d = 1) => (typeof n === "number" && Number.isFinite(n) ? n.toFixed(d) : "0.0");
    const safeIso = (ts) => {
      if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "—";
      const dt = new Date(ts);
      return Number.isNaN(dt.getTime()) ? "—" : dt.toISOString().slice(0, 16).replace("T", " ");
    };
    const renderSupRow = (label, row) => el(doc, "tr", null,
      el(doc, "th", { scope: "row" }, el(doc, "code", { text: label })),
      el(doc, "td", { className: "pb-num", text: formatNumber(row.recalls ?? 0, lang) }),
      el(doc, "td", { className: "pb-num", text: `${safeFixed(row.avgMs)} ms` }),
      el(doc, "td", { className: "pb-num", text: `${formatNumber(row.maxMs ?? 0, lang)} ms` }),
      el(doc, "td", { className: "pb-num", text: `${formatNumber(row.timeouts ?? 0, lang)} (${safeFixed((row.timeoutRate ?? 0) * 100)}%)` }),
      el(doc, "td", { className: "pb-num", text: `${row.marked ?? 0} (${row.plannedMarked ?? 0})` }),
      el(doc, "td", { className: "pb-num", text: `${row.inserted ?? 0} (${row.plannedInserted ?? 0})` }),
      showBackfill
        ? [
            el(doc, "td", { className: "pb-num", text: row.backfill ? `${row.backfill.checkedRows ?? 0}/${row.backfill.eligibleRows ?? 0}` : "—" }),
            el(doc, "td", { className: "pb-num", text: row.backfill ? formatNumber(row.backfill.callsToday ?? 0, lang) : "—" }),
            el(doc, "td", { className: "pb-mono pb-text-sm", text: row.backfill ? safeIso(row.backfill.cursorAt) : "—" }),
          ]
        : null,
    );
    supPanel = el(doc, "section", { className: "pb-panel", "data-chart-panel": "supersession" },
      el(doc, "div", { className: "pb-panel-head" },
        el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
          t("supersessionTitle"),
          renderHelpTip(doc, { label: t("supersessionTitle"), body: t("helpSupersession"), effect: t("effectReadOnly"), t }),
        ),
        el(doc, "input", {
          type: "search",
          className: "pb-input",
          style: { maxWidth: "240px" },
          placeholder: t("supersessionSearch"),
          value: state.supersessionQuery || "",
          "data-focus-key": "sup-search",
          onInput: (e) => setState({ supersessionQuery: e.target.value }, { preserveFocusKey: "sup-search" }),
        }),
      ),
      renderSupersessionChart(doc, { supersessionRecall: sup, t, lang }),
      el(doc, "div", { className: "pb-table-wrap" },
        el(doc, "table", { className: "pb-table" },
          el(doc, "thead", null, el(doc, "tr", null,
            [t("colAgent"), t("colLookups"), t("colAvg"), t("colMax"), t("colTimeouts"), t("colMarked"), t("colInserted"), ...(showBackfill ? [t("chartBackfillShort"), t("colCallsPerDay"), t("colCursorUtc")] : [])].map((h) => el(doc, "th", { text: h })),
          )),
          el(doc, "tbody", null, rows.map((r) => renderSupRow(r.agentId, r))),
          el(doc, "tfoot", null, renderSupRow(t("lblTotal"), sup.total)),
        ),
      ),
    );
  }

  return el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "16px" } }, toolbar, grid, supPanel);
}

/* --------------------------------------------------------------------------
 * PLUR1BUS Experience (7.26.0): four levels per agent or for all agents
 * -------------------------------------------------------------------------- */
const EXPERIENCE_COST_KEYS = Object.freeze({
  none: "expCostNone",
  "per-recall": "expCostPerRecall",
  background: "expCostBackground",
});

function experienceCatalog(status, lang) {
  const exp = status?.experience;
  if (!exp || !Array.isArray(exp.scopes) || !Array.isArray(exp.levels) || !exp.levels.length) return null;
  const levels = new Map(exp.levels.map((level) => [level.id, level]));
  const features = new Map((Array.isArray(exp.features) ? exp.features : []).map((f) => [f.id, f]));
  const uses = new Map((Array.isArray(exp.decisionUses) ? exp.decisionUses : []).map((u) => [u.id, u]));
  return {
    exp,
    levels,
    levelName: (id) => (levels.has(id) ? localizeExperienceText(levels.get(id).name, lang) : String(id || "")),
    featureName: (id) => localizeExperienceText(features.get(id)?.text, lang) || String(id),
    useName: (id) => localizeExperienceText(uses.get(id)?.text, lang) || String(id),
  };
}

/** One-line state of a row: level, inherited level, own selection or unchosen. */
function experienceStateText(scope, catalog, t) {
  if (scope.state === "unchosen") return t("expStateUnchosen");
  if (scope.state === "custom") {
    return t("expStateCustom", { level: catalog.levelName(scope.nearest), n: scope.deviations.length });
  }
  const level = catalog.levelName(scope.level);
  if (scope.source === "default" || scope.source === "global") {
    const own = scope.kind === "global" || (scope.kind === "default" && scope.source === "default");
    if (!own) {
      return t("expStateInherited", { level, source: t(scope.source === "default" ? "expSourceDefault" : "expSourceGlobal") });
    }
  }
  return t("expStateLevel", { level });
}

function experienceScopeTitle(scope, t) {
  if (scope.kind === "global") return t("expScopeGlobal");
  if (scope.kind === "default") return t("expScopeDefault");
  return scope.label || scope.id;
}

function renderExperienceNameList(doc, ids, nameOf, attr) {
  return el(doc, "ul", { className: "pb-exp-list", [attr]: "true" }, ids.map((id) => el(doc, "li", { text: nameOf(id) })));
}

function renderExperiencePreview(doc, ctx, catalog, scope, pick) {
  const { t, lang, canWriteAll, busyKeys, runAction, setState } = ctx;
  const preview = scope.previews?.[pick.level];
  if (!preview) return null;
  const busyKey = `experience:${scope.id}`;
  const already = scope.chosen === pick.level;
  const empty = !preview.on.length && !preview.off.length && !preview.decisionOn.length && !preview.decisionOff.length;
  const section = (label, ids, nameOf, attr) => (ids.length
    ? el(doc, "div", { className: "pb-exp-preview-group" },
        el(doc, "strong", { text: `${label} (${ids.length})` }),
        renderExperienceNameList(doc, ids, nameOf, attr))
    : null);
  const noEffectNames = preview.noEffect.map((id) => {
    const warning = (preview.warnings || []).find((w) => w.feature === id);
    const reason = warning ? localizeExperienceReason(warning.code === "needs-restart" ? "construction-bound" : warning.code, lang, catalog.featureName) : "";
    return reason ? `${catalog.featureName(id)}: ${reason}` : catalog.featureName(id);
  });
  return el(doc, "div", { className: "pb-exp-preview", "data-exp-preview": scope.id, role: "group", "aria-label": t("expPreviewTitle", { level: catalog.levelName(pick.level) }) },
    el(doc, "h4", { className: "pb-card-title", text: t("expPreviewTitle", { level: catalog.levelName(pick.level) }) }),
    already ? el(doc, "div", { className: "pb-muted", text: t("expPreviewAlready") }) : null,
    preview.shadowedBy
      ? el(doc, "div", { className: "pb-banner is-warn", "data-exp-shadowed": preview.shadowedBy, text: t("expPreviewShadowed", {
          source: t(preview.shadowedBy === "agent" ? "expScopeAgentSource" : preview.shadowedBy === "default" ? "expSourceDefault" : "expSourceGlobal"),
          level: catalog.levelName(preview.effectiveLevel),
        }) })
      : null,
    empty ? el(doc, "div", { className: "pb-muted", text: t("expPreviewNothing") }) : null,
    section(t("expPreviewOn"), preview.on, catalog.featureName, "data-exp-on"),
    section(t("expPreviewOff"), preview.off, catalog.featureName, "data-exp-off"),
    noEffectNames.length
      ? el(doc, "div", { className: "pb-exp-preview-group" },
          el(doc, "strong", { text: `${t("expPreviewNoEffect")} (${noEffectNames.length})` }),
          el(doc, "ul", { className: "pb-exp-list", "data-exp-noeffect": "true" }, noEffectNames.map((text) => el(doc, "li", { text }))))
      : null,
    section(t("expPreviewDecisionOn"), preview.decisionOn, catalog.useName, "data-exp-decision-on"),
    section(t("expPreviewDecisionOff"), preview.decisionOff, catalog.useName, "data-exp-decision-off"),
    preview.needsRestart ? el(doc, "div", { className: "pb-muted", text: t("expPreviewRestart") }) : null,
    el(doc, "div", { className: "pb-muted", "data-exp-immediate": "true", text: t("expAppliesNow") }),
    el(doc, "div", { className: "pb-row" },
      el(doc, "button", {
        type: "button",
        className: "pb-btn pb-btn-primary",
        "data-exp-apply": scope.id,
        disabled: !canWriteAll || busyKeys.has(busyKey) || already,
        text: t("expApply"),
        onClick: async () => {
          const res = await runAction(busyKey, "experience.set", { scope: scope.id, level: pick.level });
          if (res?.ok === true) setState({ expPick: null });
        },
      }),
      el(doc, "button", {
        type: "button",
        className: "pb-btn",
        "data-exp-cancel": scope.id,
        text: t("cancel"),
        onClick: () => setState({ expPick: null }),
      }),
    ),
  );
}

function renderExperienceLevelCard(doc, ctx, catalog, scope, level, pick) {
  const { t, lang, canWriteAll, busyKeys, setState } = ctx;
  const busyKey = `experience:${scope.id}`;
  const isChosen = scope.chosen === level.id;
  const isEffective = !isChosen && scope.level === level.id;
  const picked = pick?.scope === scope.id && pick.level === level.id;
  const unmeasured = Array.isArray(level.unmeasured) ? level.unmeasured.length : 0;
  const requires = Array.isArray(level.requires) ? level.requires : [];
  return el(doc, "button", {
    type: "button",
    className: `pb-exp-level${isChosen ? " is-active" : ""}${isEffective ? " is-effective" : ""}${picked ? " is-picked" : ""}`,
    "data-exp-level": level.id,
    "aria-pressed": isChosen || picked ? "true" : "false",
    disabled: !canWriteAll || busyKeys.has(busyKey),
    onClick: () => setState({ expPick: { scope: scope.id, level: level.id } }),
  },
    el(doc, "span", { className: "pb-exp-level-name" },
      localizeExperienceText(level.name, lang),
      isChosen ? el(doc, "span", { className: "pb-badge is-ok", text: t("expChosen") }) : null,
      isEffective ? el(doc, "span", { className: "pb-badge is-info", text: t("expInheritedMark") }) : null,
    ),
    el(doc, "span", { className: "pb-exp-level-tagline", text: localizeExperienceText(level.tagline, lang) }),
    el(doc, "span", { className: "pb-exp-level-meta" },
      el(doc, "span", { className: `pb-badge ${level.cost === "none" ? "is-ok" : level.cost === "per-recall" ? "is-info" : "is-warn"}`, "data-exp-cost": level.cost, text: t(EXPERIENCE_COST_KEYS[level.cost] || "expCostNone") }),
      unmeasured > 0 ? el(doc, "span", { className: "pb-badge is-muted", title: t("expUnmeasuredHint"), "data-exp-unmeasured": String(unmeasured), text: t("expUnmeasured", { n: unmeasured }) }) : null,
    ),
    requires.length
      ? el(doc, "span", { className: "pb-exp-level-req" },
          el(doc, "span", { className: "pb-muted", text: `${t("expRequires")}:` }),
          requires.map((req) => el(doc, "span", { className: "pb-exp-req", "data-exp-req": req.id },
            `${localizeExperienceText(req.text, lang)} (${req.met === true ? t("expMet") : req.met === false ? t("expNotMet") : t("expUnknown")})`)))
      : null,
  );
}

/**
 * The "PLUR1BUS Experience" card for the Models tab: one block per row (base
 * level and agents without their own choice for "All", the agent itself for a
 * single agent), four level cards, a preview before anything is written, and
 * the computed state (level, own selection with deviations, or unchosen).
 * @param {Document} doc DOM document.
 * @param {object} ctx View context of the Models tab.
 * @param {string} selectedAgent "all" or an agent id.
 * @returns {HTMLElement|null} Panel, or null when the backend sends no experience block.
 */
export function renderExperiencePanel(doc, ctx, selectedAgent = "all") {
  const { status, state, setState, t, lang, canWriteAll, busyKeys, runAction } = ctx;
  const catalog = experienceCatalog(status, lang);
  if (!catalog) return null;
  const scopes = selectedAgent === "all"
    ? catalog.exp.scopes.filter((s) => s.kind !== "agent")
    : catalog.exp.scopes.filter((s) => s.id === selectedAgent);
  const agentRows = selectedAgent === "all" ? catalog.exp.scopes.filter((s) => s.kind === "agent") : [];
  if (!scopes.length) return null;
  const pick = state.expPick && typeof state.expPick === "object" ? state.expPick : null;
  const cards = scopes.map((scope) => {
    const busyKey = `experience:${scope.id}`;
    const deviations = Array.isArray(scope.deviations) ? scope.deviations : [];
    const showPreview = pick && pick.scope === scope.id && catalog.levels.has(pick.level);
    return el(doc, "article", { className: "pb-card pb-exp-scope", "data-exp-scope": scope.id },
      el(doc, "div", { className: "pb-card-head" },
        el(doc, "h3", { className: "pb-card-title" },
          experienceScopeTitle(scope, t),
          scope.kind === "agent" && scope.label && scope.label !== scope.id ? [" ", el(doc, "code", { text: scope.id })] : null,
        ),
        el(doc, "span", { className: `pb-badge ${scope.state === "level" ? "is-ok" : scope.state === "custom" ? "is-warn" : "is-muted"}`, "data-exp-state": scope.state, text: experienceStateText(scope, catalog, t) }),
      ),
      scope.state === "unchosen"
        ? el(doc, "div", { className: "pb-muted", text: t("expStateUnchosenSub", { level: catalog.levelName(scope.nearest) }) })
        : null,
      scope.state === "custom" && deviations.length
        ? el(doc, "details", { className: "pb-adv-drawer", "data-exp-deviations": String(deviations.length) },
            el(doc, "summary", { text: t("expDeviationsTitle", { n: deviations.length }) }),
            el(doc, "ul", { className: "pb-exp-list" }, deviations.map((d) => el(doc, "li", {
              text: `${catalog.featureName(d.feature)}: ${localizeExperienceReason(d.reason, lang, catalog.featureName)}`,
            }))))
        : null,
      el(doc, "div", { className: "pb-exp-levels", role: "group", "aria-label": t("expTitle") },
        [...catalog.levels.values()].map((level) => renderExperienceLevelCard(doc, ctx, catalog, scope, level, pick))),
      showPreview ? renderExperiencePreview(doc, ctx, catalog, scope, pick) : null,
      scope.chosen
        ? el(doc, "div", { className: "pb-row" },
            el(doc, "button", {
              type: "button",
              className: "pb-btn pb-btn-ghost pb-btn-sm",
              "data-exp-reset": scope.id,
              disabled: !canWriteAll || busyKeys.has(busyKey),
              text: t("expReset"),
              title: t("expResetHint"),
              onClick: async () => {
                const res = await runAction(busyKey, "experience.set", { scope: scope.id, level: "" });
                if (res?.ok === true && pick?.scope === scope.id) setState({ expPick: null });
              },
            }))
        : null,
    );
  });
  const decisionIds = (Array.isArray(catalog.exp.decisionUses) ? catalog.exp.decisionUses : []);
  return el(doc, "section", { className: "pb-panel", "data-exp-panel": "true" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title", text: t("expTitle") }),
        el(doc, "p", { className: "pb-panel-desc", text: t("expDesc") }),
        el(doc, "p", { className: "pb-panel-desc", "data-exp-immediate": "true", text: t("expAppliesNow") }),
      ),
    ),
    catalog.exp.unchosen === true
      ? el(doc, "div", { className: "pb-banner is-info", "data-exp-banner": "unchosen", text: t("expUnchosenBanner") })
      : null,
    el(doc, "div", { className: "pb-grid-2" }, cards),
    agentRows.length
      ? el(doc, "div", { className: "pb-exp-agents", "data-exp-agents": "true" }, agentRows.map((row) => el(doc, "div", { className: "pb-row pb-exp-agent-row", "data-exp-agent": row.id },
          el(doc, "span", { className: "pb-text-sm", text: `${row.label || row.id}: ${experienceStateText(row, catalog, t)}` }),
          el(doc, "button", {
            type: "button",
            className: "pb-btn pb-btn-ghost pb-btn-sm",
            text: t("expOverviewManage"),
            onClick: () => setState({ selectedAgent: row.id }, { syncUrl: true }),
          }))))
      : null,
    decisionIds.length
      ? el(doc, "details", { className: "pb-adv-drawer" },
          el(doc, "summary", { text: t("expDecisionTitle") }),
          el(doc, "p", { className: "pb-setting-help", text: t("expDecisionHint") }),
          el(doc, "dl", { className: "pb-dl" }, decisionIds.flatMap((use) => [
            el(doc, "dt", { text: localizeExperienceText(use.text, lang) }),
            el(doc, "dd", { text: catalog.levelName(use.minLevel) }),
          ])))
      : null,
  );
}

/**
 * Short experience card for the Overview: state per row and a way to the
 * Models tab. Shows the unchosen note on installations that never picked a level.
 * @param {Document} doc DOM document.
 * @param {object} ctx Overview context.
 * @returns {HTMLElement|null}
 */
export function renderExperienceSummary(doc, ctx) {
  const { status, t, lang, navigateTab } = ctx;
  const catalog = experienceCatalog(status, lang);
  if (!catalog) return null;
  const rows = catalog.exp.scopes.filter((s) => s.kind === "default" || s.kind === "agent");
  return el(doc, "section", { className: "pb-panel", "data-exp-summary": "true" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title", text: t("expOverviewTitle") }),
        el(doc, "p", { className: "pb-panel-desc", text: t("expAppliesNow") }),
      ),
      el(doc, "button", {
        type: "button",
        className: "pb-btn pb-btn-sm",
        "data-exp-open": "true",
        text: t("expOverviewManage"),
        onClick: () => navigateTab("models", { agent: "all" }),
      }),
    ),
    catalog.exp.unchosen === true
      ? el(doc, "div", { className: "pb-banner is-info", "data-exp-banner": "unchosen", text: t("expUnchosenBanner") })
      : null,
    el(doc, "div", { className: "pb-exp-summary-rows" }, rows.map((row) => el(doc, "div", { className: "pb-row", "data-exp-summary-row": row.id },
      el(doc, "span", { className: "pb-text-sm", text: `${experienceScopeTitle(row, t)}: ${experienceStateText(row, catalog, t)}` })))),
  );
}

/* --------------------------------------------------------------------------
 * VIEW 3: Models & Agents
 * -------------------------------------------------------------------------- */
function renderKnowledgeBudget(doc, agent, ctx) {
  const budget = agent.knowledgeBudget;
  if (!budget) return null;
  const { t, canWriteAll, busyKeys, runAction } = ctx;
  const key = `knowledge.budget:${agent.id}`;
  const disabled = !canWriteAll || busyKeys.has(key);
  const own = budget.source === "agent";
  const source = own ? t("knowledgeAgent") : budget.source === "global" ? t("knowledgeGlobal") : t("knowledgeDefault");
  const save = (tokens) => runAction(key, "knowledge.budget", { agent: agent.id, tokens });
  const input = keepDraft(ctx, key, el(doc, "input", {
    type: "number", min: 4000, max: 128000, step: 1, required: true,
    className: "pb-input pb-num", value: budget.cap, disabled,
    "aria-label": `${t("knowledgeLimit")} (${agent.id})`,
  }));
  const submit = () => {
    if (typeof input.reportValidity === "function" && !input.reportValidity()) return;
    save(input.value);
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } });
  return el(doc, "div", { className: "pb-setting-row", "data-knowledge-budget": agent.id },
    el(doc, "div", { className: "pb-setting-label", text: t("knowledgeLimit") }),
    el(doc, "div", { className: "pb-muted", text: t("knowledgeEffective", { val: budget.cap, source, chars: budget.capacityChars }) }),
    el(doc, "div", { className: "pb-setting-help" },
      el(doc, "div", { text: budget.fallbackModels?.length
        ? t("knowledgeFallbacks", { models: budget.fallbackModels.join(" → ") }) : t("knowledgeNoFallbacks") }),
      el(doc, "div", { text: t("knowledgeHelp") }),
    ),
    el(doc, "div", { className: "pb-setting-control" },
      input,
      el(doc, "button", { type: "button", className: "pb-btn pb-btn-sm", disabled, text: t("save"), onClick: submit }),
      own ? el(doc, "button", { type: "button", className: "pb-btn pb-btn-sm", disabled, text: t("knowledgeInherit"), onClick: () => save("inherit") }) : null,
    ),
  );
}

/**
 * Render the Models & Agents tab, including each chat agent's output limit.
 * @param {Document} doc
 * @param {object} ctx
 * @returns {Node}
 */
export function renderModelsView(doc, ctx) {
  const { status, state, setState, t, lang, pendingSet, canWriteAll, busyKeys, runAction, settingsByCard } = ctx;
  const featureModels = status.featureModels || {};
  const fmAgents = Array.isArray(featureModels.agents) ? featureModels.agents : [];
  const chatAgents = Array.isArray(status.chatModels?.agents) ? status.chatModels.agents : [];
  const compAgents = Array.isArray(status.compactionModels?.agents) ? status.compactionModels.agents : [];
  const compShared = status.compactionModels?.shared || "";
  const subWorkspaces = Array.isArray(status.subagentModels?.workspaces) ? status.subagentModels.workspaces : [];
  const tempPresets = Array.isArray(status.temperaments?.presets) ? status.temperaments.presets : [];
  const tempAgents = Array.isArray(status.temperaments?.agents) ? status.temperaments.agents : [];

  const allAgentIds = [...new Set([
    ...chatAgents.map((a) => a.id),
    ...fmAgents.map((a) => a.id),
    ...tempAgents.filter((a) => a.id !== "default").map((a) => a.id),
    ...(Array.isArray(status.experience?.scopes) ? status.experience.scopes.filter((a) => a.kind === "agent").map((a) => a.id) : []),
  ])];
  const selectedAgent = state.selectedAgent && allAgentIds.includes(state.selectedAgent) ? state.selectedAgent : "all";
  const matchesAgent = (id) => selectedAgent === "all" || id === selectedAgent;

  const fullCatalog = [...new Map(
    [...fmAgents, ...chatAgents].flatMap((a) => (Array.isArray(a.models) ? a.models : [])).map((m) => [m.id, m]),
  ).values()];

  const hostDefaultSetting = (settingsByCard.get("llm-tasks") || []).find((s) => s.id === "llmRouter.defaultModel") || null;

  // Agent selector pill bar
  const agentBar = el(doc, "section", { className: "pb-panel" },
    el(doc, "div", { className: "pb-pills", role: "tablist", "aria-label": t("ariaAgentFilter") },
      el(doc, "button", {
        type: "button",
        className: `pb-pill${selectedAgent === "all" ? " is-active" : ""}`,
        text: t("modelsAgentAll"),
        onClick: () => setState({ selectedAgent: "all" }, { syncUrl: true }),
      }),
      allAgentIds.map((id) => {
        const label = chatAgents.find((a) => a.id === id)?.label || fmAgents.find((a) => a.id === id)?.label || id;
        return el(doc, "button", {
          type: "button",
          className: `pb-pill${selectedAgent === id ? " is-active" : ""}`,
          text: label !== id ? `${label} (${id})` : id,
          onClick: () => setState({ selectedAgent: id }, { syncUrl: true }),
        });
      }),
    ),
  );

  // Global background default
  const globalPanel = hostDefaultSetting
    ? el(doc, "section", { className: "pb-panel" },
        el(doc, "div", { className: "pb-panel-head" },
          el(doc, "div", null,
            el(doc, "h2", { className: "pb-panel-title", text: t("modelsGlobalDefault") }),
            el(doc, "p", { className: "pb-panel-desc", text: t("modelsGlobalDefaultDesc") }),
          ),
        ),
        renderSettingControl(doc, hostDefaultSetting, ctx, { models: fullCatalog }),
      )
    : null;

  // Chat Model + Compaction Model 2-col
  const filteredChat = chatAgents.filter((a) => matchesAgent(a.id));
  const chatPanel = el(doc, "section", { className: "pb-panel" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title", text: t("modelsChatTitle") }),
        el(doc, "p", { className: "pb-panel-desc", text: t("modelsChatDesc") }),
      ),
    ),
    filteredChat.length
      ? el(doc, "div", { className: "pb-grid-2" }, filteredChat.map((agent) => {
          const busyKey = `chat.model:${agent.id}`;
          return el(doc, "article", { className: "pb-card" },
            el(doc, "div", { className: "pb-card-head" },
              el(doc, "h3", { className: "pb-card-title" },
                agent.label || agent.id,
                agent.label && agent.label !== agent.id ? [" ", el(doc, "code", { text: agent.id })] : null,
                (pendingSet.has(`chat:${agent.id}`) || pendingSet.has(`chatModel:${agent.id}`))
                  ? el(doc, "span", { className: "pb-pending-chip", text: t("pendingBadge") })
                  : null,
              ),
            ),
            el(doc, "div", { className: "pb-muted", text: t("modelsRunningNow", { val: agent.running || t("none") }) }),
            renderModelCombobox(doc, {
              models: agent.models || fullCatalog,
              value: agent.chosen || "",
              emptyLabel: t("modelsProfileDefault"),
              disabled: !canWriteAll,
              busy: busyKeys.has(busyKey),
              ariaLabel: t("ariaChatModel", { id: agent.id }),
              t,
              onSelect: (model) => runAction(busyKey, "chat.model", { agent: agent.id, chat_model: model }),
            }),
            renderKnowledgeBudget(doc, agent, ctx),
          );
        }))
      : el(doc, "div", { className: "pb-empty", text: t("modelsEmptyChat") }),
  );

  const filteredComp = compAgents.filter((a) => matchesAgent(a.id));
  const compPanel = filteredComp.length
    ? el(doc, "section", { className: "pb-panel" },
        el(doc, "div", { className: "pb-panel-head" },
          el(doc, "div", null,
            el(doc, "h2", { className: "pb-panel-title", text: t("modelsCompactionTitle") }),
            el(doc, "p", { className: "pb-panel-desc", text: t("modelsCompactionDesc") }),
          ),
        ),
        el(doc, "div", { className: "pb-grid-2" }, filteredComp.map((agent) => {
          const busyKey = `compaction.model:${agent.id}`;
          return el(doc, "article", { className: "pb-card" },
            el(doc, "h3", { className: "pb-card-title" }, agent.label || agent.id, agent.label && agent.label !== agent.id ? [" ", el(doc, "code", { text: agent.id })] : null),
            el(doc, "div", { className: "pb-muted", text: t("modelsWithoutChoice", { val: compShared || t("lblSessionModel") }) }),
            renderModelCombobox(doc, {
              models: agent.models || fullCatalog,
              value: agent.chosen || "",
              emptyLabel: t("modelsNoOwnModel"),
              disabled: !canWriteAll,
              busy: busyKeys.has(busyKey),
              ariaLabel: t("ariaCompactionModel", { id: agent.id }),
              t,
              onSelect: (model) => runAction(busyKey, "compaction.model", { agent: agent.id, compaction_model: model }),
            }),
          );
        })),
      )
    : null;

  // Temperaments
  const filteredTemp = tempAgents.filter((a) => a.id === "default" || matchesAgent(a.id));
  const tempPanel = filteredTemp.length && tempPresets.length
    ? el(doc, "section", { className: "pb-panel" },
        el(doc, "div", { className: "pb-panel-head" },
          el(doc, "div", null,
            el(doc, "h2", { className: "pb-panel-title", text: t("modelsTemperamentTitle") }),
            el(doc, "p", { className: "pb-panel-desc", text: t("modelsTemperamentDesc") }),
          ),
        ),
        el(doc, "div", { className: "pb-grid-2" }, filteredTemp.map((agent) => {
          const busyKey = `temperament:${agent.id}`;
          const chosen = typeof agent.chosen === "string" ? agent.chosen : "";
          const known = tempPresets.some((p) => p.id === chosen);
          const select = el(doc, "select", {
            className: "pb-select",
            disabled: !canWriteAll || busyKeys.has(busyKey),
            "aria-label": t("ariaTemperament", { id: agent.id }),
            onChange: (e) => {
              if (e.target.value !== "custom") {
                runAction(busyKey, "temperament.set", { agent: agent.id, temperament: e.target.value });
              }
            },
          },
            el(doc, "option", { value: "", selected: !chosen, text: t("modelsNoOwnChoice") }),
            chosen && !known ? el(doc, "option", { value: "custom", selected: true, disabled: true, text: t("lblCustomValues") }) : null,
            tempPresets.map((preset) => {
              const locPreset = localizeTemperamentPreset(preset, lang);
              return el(doc, "option", { value: preset.id, selected: preset.id === chosen, text: locPreset.label });
            }),
          );
          const agentHeading = agent.id === "default" ? t("lblAllOtherAgents") : (agent.label || agent.id);
          return el(doc, "article", { className: "pb-card" },
            el(doc, "div", { className: "pb-card-head" },
              el(doc, "h3", { className: "pb-card-title" },
                agentHeading,
                agent.id !== "default" && agent.label && agent.label !== agent.id ? [" ", el(doc, "code", { text: agent.id })] : null,
                pendingSet.has(`temperament:${agent.id}`) ? el(doc, "span", { className: "pb-pending-chip", text: t("pendingBadge") }) : null,
              ),
            ),
            el(doc, "div", { className: "pb-muted", text: t("modelsRunningNow", { val: agent.running || "—" }) }),
            select,
            el(doc, "div", { className: "pb-setting-help", text: t("modelsWithoutChoice", { val: agent.fallback || "—" }) }),
          );
        })),
        el(doc, "details", { className: "pb-adv-drawer" },
          el(doc, "summary", { text: t("modelsTemperamentLegend") }),
          el(doc, "dl", { className: "pb-dl", style: { marginTop: "8px" } }, tempPresets.flatMap((p) => {
            const locPreset = localizeTemperamentPreset(p, lang);
            return [
              el(doc, "dt", { text: p.id }),
              el(doc, "dd", { text: locPreset.legend }),
            ];
          })),
        ),
      )
    : null;

  // Subagents
  const filteredSubs = subWorkspaces.filter((ws) => Array.isArray(ws.agents) && ws.agents.length > 0 && (selectedAgent === "all" || ws.id === selectedAgent));
  const subPanel = filteredSubs.length
    ? el(doc, "section", { className: "pb-panel" },
        el(doc, "div", { className: "pb-panel-head" },
          el(doc, "div", null,
            el(doc, "h2", { className: "pb-panel-title", text: t("modelsSubagentsTitle") }),
            el(doc, "p", { className: "pb-panel-desc", text: t("modelsSubagentsDesc") }),
          ),
        ),
        filteredSubs.map((ws) => el(doc, "details", { className: "pb-adv-drawer", open: filteredSubs.length === 1 },
          el(doc, "summary", { text: `${ws.label || ws.id} (${ws.agents.length})` }),
          el(doc, "div", { className: "pb-grid-2", style: { marginTop: "10px" } }, ws.agents.map((sub) => {
            const busyKey = `chat.model:${sub.id}`;
            return el(doc, "article", { className: "pb-card" },
              el(doc, "div", { className: "pb-card-title" }, sub.label || sub.id, sub.label !== sub.id ? [" ", el(doc, "code", { text: sub.id })] : null),
              el(doc, "div", { className: "pb-muted", text: t("modelsRunningNow", { val: sub.running || t("none") }) }),
              renderModelCombobox(doc, {
                models: sub.models || fullCatalog,
                value: sub.chosen || "",
                emptyLabel: t("modelsProfileDefault"),
                disabled: !canWriteAll,
                busy: busyKeys.has(busyKey),
                ariaLabel: t("ariaSubagentModel", { id: sub.id }),
                t,
                onSelect: (model) => runAction(busyKey, "chat.model", { agent: sub.id, chat_model: model }),
              }),
            );
          })),
        )),
      )
    : null;

  // 21-task LLM Matrix
  const visibleFmAgents = fmAgents.filter((a) => matchesAgent(a.id));
  const activeTaskAgent = visibleFmAgents[0] || fmAgents[0] || null;
  const tasks = Array.isArray(activeTaskAgent?.features) ? activeTaskAgent.features : [];
  const taskQuery = (state.taskQuery || "").trim().toLowerCase();
  const onlyOverrides = state.taskOnlyOverrides === true;

  const filteredTasks = tasks.filter((task) => {
    const locTask = localizeLlmTask(task, lang);
    if (taskQuery && !`${task.id} ${task.label || ""} ${task.card || ""} ${locTask.label} ${locTask.cardLabel}`.toLowerCase().includes(taskQuery)) return false;
    if (onlyOverrides) {
      return visibleFmAgents.some((a) => (a.features || []).some((f) => f.id === task.id && f.model));
    }
    return true;
  });

  const tasksPanel = visibleFmAgents.length
    ? el(doc, "section", { className: "pb-panel" },
        el(doc, "div", { className: "pb-panel-head" },
          el(doc, "div", null,
            el(doc, "h2", { className: "pb-panel-title", text: t("modelsTasksTitle") }),
            el(doc, "p", { className: "pb-panel-desc", text: t("modelsTasksDesc") }),
          ),
          el(doc, "div", { className: "pb-row" },
            el(doc, "input", {
              type: "search",
              className: "pb-input",
              style: { maxWidth: "220px" },
              placeholder: t("modelsTasksFilter"),
              value: state.taskQuery || "",
              "data-focus-key": "task-search",
              onInput: (e) => setState({ taskQuery: e.target.value }, { preserveFocusKey: "task-search" }),
            }),
            el(doc, "label", { className: "pb-checkbox-label" },
              el(doc, "input", { type: "checkbox", checked: onlyOverrides, onChange: (e) => setState({ taskOnlyOverrides: e.target.checked }) }),
              t("modelsOnlyOverrides"),
            ),
          ),
        ),
        // Per-agent default (*) row
        el(doc, "div", { className: "pb-grid-3" }, visibleFmAgents.map((agent) => {
          const busyKey = `fm:${agent.id}.*`;
          return el(doc, "article", { className: "pb-card" },
            el(doc, "div", { className: "pb-card-title" },
              t("lblAgentDefaultTitle", { agent: agent.label || agent.id }),
              pendingSet.has(`model:${agent.id}.*`) ? el(doc, "span", { className: "pb-pending-chip", text: t("pendingBadge") }) : null,
            ),
            el(doc, "div", { className: "pb-muted", text: t("lblChatFallback", { val: agent.defaultModel || "—" }) }),
            renderModelCombobox(doc, {
              models: agent.models || fullCatalog,
              value: agent.agentDefault || "",
              emptyLabel: t("modelsNoAgentDefault"),
              disabled: !canWriteAll,
              busy: busyKeys.has(busyKey),
              permissions: true,
              ariaLabel: t("ariaBackgroundModel", { id: agent.id }),
              t,
              onSelect: (model) => runAction(busyKey, "feature.model", { agent: agent.id, feature: "*", model }),
            }),
          );
        })),
        // Per-task rows
        el(doc, "div", { className: "pb-table-wrap" },
          el(doc, "table", { className: "pb-table" },
            el(doc, "thead", null, el(doc, "tr", null,
              el(doc, "th", { text: t("colTask") }),
              ...visibleFmAgents.map((a) => el(doc, "th", { text: a.label || a.id })),
            )),
            el(doc, "tbody", null, filteredTasks.map((task) => {
              const locTask = localizeLlmTask(task, lang);
              return el(doc, "tr", null,
                el(doc, "th", { scope: "row" },
                  el(doc, "div", { text: locTask.label }),
                  el(doc, "div", { className: "pb-muted", text: locTask.cardLabel }),
                ),
                ...visibleFmAgents.map((agent) => {
                  const feat = (agent.features || []).find((f) => f.id === task.id) || {};
                  const busyKey = `fm:${agent.id}.${task.id}`;
                  const pending = pendingSet.has(`model:${agent.id}.${task.id}`);
                  return el(doc, "td", { style: { minWidth: "220px" } },
                    renderModelCombobox(doc, {
                      models: agent.models || fullCatalog,
                      value: feat.model || "",
                      emptyLabel: t("modelsInherit"),
                      disabled: !canWriteAll,
                      busy: busyKeys.has(busyKey),
                      permissions: true,
                      ariaLabel: `${locTask.label} (${agent.id})`,
                      t,
                      onSelect: (model) => runAction(busyKey, "feature.model", { agent: agent.id, feature: task.id, model }),
                    }),
                    el(doc, "div", { className: "pb-muted", style: { marginTop: "4px" } },
                      feat.inheritedModel ? t("modelsInherits", { val: feat.inheritedModel }) : t("modelsInherit"),
                      pending ? el(doc, "span", { className: "pb-pending-chip", text: t("pendingBadge") }) : null,
                    ),
                  );
                }),
              );
            })),
          ),
        ),
      )
    : null;

  return el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "16px" } },
    agentBar,
    globalPanel,
    chatPanel,
    compPanel,
    renderExperiencePanel(doc, ctx, selectedAgent),
    tempPanel,
    subPanel,
    tasksPanel,
  );
}

/* --------------------------------------------------------------------------
 * VIEW 4: Skills & Curation
 * -------------------------------------------------------------------------- */
export function renderSkillsView(doc, ctx) {
  const { status, state, setState, t, lang, canWriteAll, canAdminAll, busyKeys, runAction, confirmAction } = ctx;
  const sw = status.skillWorkshop || {};
  const counts = sw.counts || { pending: 0, active: 0, rejected: 0 };
  const available = sw.available === true;
  const defaultTab = (Number(counts.pending) || 0) > 0 ? "pending" : "all";
  const tab = state.skillsTab || defaultTab;
  const query = (state.skillsQuery || "").trim().toLowerCase();

  const flatProposals = [];
  for (const ws of Array.isArray(sw.workspaces) ? sw.workspaces : []) {
    for (const ag of Array.isArray(ws.agents) ? ws.agents : []) {
      for (const prop of Array.isArray(ag.proposals) ? ag.proposals : []) {
        flatProposals.push({ workspace: ws.id, agentId: ag.agentId, proposal: prop });
      }
    }
  }

  const filtered = flatProposals.filter(({ workspace, agentId, proposal }) => {
    const isPending = proposal.status === "pending_review" || proposal.status === "activation_partial";
    if (tab === "pending" && !isPending) return false;
    if (tab === "active" && proposal.status !== "active") return false;
    if (tab === "declined") return false;
    if (query) {
      const hay = `${workspace} ${agentId} ${proposal.title || ""} ${proposal.skillName || ""} ${proposal.category || ""} ${proposal.description || ""}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const header = el(doc, "section", { className: "pb-panel" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
          t("skillsTitle"),
          renderHelpTip(doc, { label: t("skillsTitle"), body: t("helpSkills"), effect: t("effectWorkshop"), t }),
        ),
        el(doc, "p", { className: "pb-panel-desc", text: t("skillsDesc") }),
      ),
      renderBadge(doc, available ? "ready" : "unavailable", lang, t("lblAutoApplyBadge", { mode: localizeValueLabel(null, sw.mode || "host", lang, t) })),
    ),
    !available ? el(doc, "div", { className: "pb-banner is-warn", text: t("skillsUnavailable") }) : null,
    renderSkillDefaultBanner(doc, ctx, sw),
    el(doc, "div", { className: "pb-toolbar" },
      el(doc, "div", { className: "pb-pills" }, [
        ["pending", t("skillsTabPending", { n: counts.pending || 0 })],
        ["active", t("skillsTabActive", { n: counts.active || 0 })],
        ["declined", t("skillsTabDeclined", { n: counts.rejected || 0 })],
        ["all", t("skillsTabAll", { n: flatProposals.length })],
      ].map(([id, label]) => el(doc, "button", {
        type: "button",
        className: `pb-pill${tab === id ? " is-active" : ""}`,
        text: label,
        onClick: () => setState({ skillsTab: id }),
      }))),
      el(doc, "input", {
        type: "search",
        className: "pb-input",
        style: { maxWidth: "300px" },
        placeholder: t("skillsSearch"),
        value: state.skillsQuery || "",
        "data-focus-key": "skills-search",
        onInput: (e) => setState({ skillsQuery: e.target.value }, { preserveFocusKey: "skills-search" }),
      }),
    ),
  );

  if (tab === "declined") {
    return el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "16px" } },
      header,
      el(doc, "div", { className: "pb-empty", text: t("skillsDeclinedNote", { n: counts.rejected || 0 }) }),
    );
  }

  const cards = filtered.length
    ? el(doc, "div", { className: "pb-grid-2" }, filtered.map(({ workspace, agentId, proposal }) => {
        const busyKey = `skill:${agentId}:${proposal.id}`;
        const busy = busyKeys.has(busyKey);
        const st = proposal.status || "pending_review";
        const conf = Number.isFinite(proposal.confidence) ? `${Math.round(proposal.confidence * 100)}%` : "—";
        const actions = [];
        // Approve and withdraw change the agent's active instructions: they run
        // as operator.admin (plur1bus.control.adminAction). Without it they stay
        // visible but locked, with the admin hint; declining needs admin as well.
        const adminLocked = !canAdminAll;
        let adminHint = null;
        if (canWriteAll && available) {
          if (adminLocked) {
            adminHint = el(doc, "div", { className: "pb-muted", "data-admin-required": "true" }, richText(doc, t("skillsAdminRequired")));
          }
          if (st === "pending_review" && proposal.bound && proposal.targetArchived === true) {
            // 7.27.0 (sync option): the target is archived in the Workshop, so a plain approval cannot work.
            // The server repeats every check (archive state, base hash, liveness) when the dialog is confirmed.
            actions.push(el(doc, "button", {
              type: "button", className: "pb-btn pb-btn-sm pb-btn-primary", disabled: busy || adminLocked, text: t("skillsRestoreApprove"),
              "data-skill-action": "restore-approve",
              onClick: () => confirmAction({
                title: t("skillsRestoreConfirmTitle"),
                body: t("skillsRestoreConfirmBody", { name: proposal.skillName, agent: agentId }),
                danger: false,
                onConfirm: () => runAction(busyKey, "skill.restoreApprove", { agent: agentId, proposal: proposal.id, ack: "restore-approve" }),
              }),
            }));
          } else if (st === "pending_review" && proposal.bound) {
            actions.push(el(doc, "button", {
              type: "button", className: "pb-btn pb-btn-sm pb-btn-primary", disabled: busy || adminLocked, text: t("skillsApprove"),
              onClick: () => runAction(busyKey, "skill.approve", { agent: agentId, proposal: proposal.id }),
            }));
          }
          if (st === "activation_partial") {
            actions.push(el(doc, "button", {
              type: "button", className: "pb-btn pb-btn-sm pb-btn-primary", disabled: busy || adminLocked, text: t("skillsFinishApproval"),
              onClick: () => runAction(busyKey, "skill.approve", { agent: agentId, proposal: proposal.id }),
            }));
          }
          if (st === "pending_review") {
            actions.push(el(doc, "button", {
              type: "button", className: "pb-btn pb-btn-sm pb-btn-danger", disabled: busy || adminLocked, text: t("skillsDecline"),
              onClick: () => confirmAction({
                title: t("skillsConfirmDeclineTitle"),
                body: t("skillsConfirmDeclineBody", { name: proposal.title || proposal.skillName, agent: agentId }),
                danger: true,
                onConfirm: () => runAction(busyKey, "skill.reject", { agent: agentId, proposal: proposal.id }),
              }),
            }));
          } else {
            actions.push(el(doc, "button", {
              type: "button", className: "pb-btn pb-btn-sm pb-btn-danger", disabled: busy || adminLocked, text: t("skillsWithdraw"),
              onClick: () => confirmAction({
                title: t("skillsConfirmWithdrawTitle"),
                body: t("skillsConfirmWithdrawBody", { name: proposal.title || proposal.skillName, agent: agentId }),
                danger: true,
                onConfirm: () => runAction(busyKey, "skill.retire", { agent: agentId, proposal: proposal.id }),
              }),
            }));
          }
        }
        return el(doc, "article", { className: "pb-card" },
          el(doc, "div", { className: "pb-card-head" },
            el(doc, "div", null,
              el(doc, "h3", { className: "pb-card-title", text: proposal.title || proposal.skillName }),
              el(doc, "div", { className: "pb-muted" }, el(doc, "code", { text: workspace }), " / ", el(doc, "code", { text: agentId }), " · ", el(doc, "code", { text: proposal.skillName })),
            ),
            (() => {
              const extraBadges = hostBadges(doc, proposal, st, t);
              return extraBadges.length ? el(doc, "div", { className: "pb-row" }, renderBadge(doc, st, lang), ...extraBadges) : renderBadge(doc, st, lang);
            })(),
          ),
          el(doc, "div", { className: "pb-text-sm", text: proposal.description || "" }),
          proposal.benefit ? el(doc, "div", { className: "pb-muted" }, el(doc, "strong", { text: `${t("skillsBenefit")}: ` }), proposal.benefit) : null,
          el(doc, "div", { className: "pb-muted pb-num", text: t("lblSkillMeta", { cat: proposal.category || "workflow", memories: proposal.memories ?? 0, conf, date: (proposal.discoveredAt || "").slice(0, 10) || "—" }) }),
          st === "pending_review" && !proposal.bound ? el(doc, "div", { className: "pb-muted", text: t("skillsUnboundNote") }) : null,
          st === "pending_review" && proposal.targetArchived === true ? el(doc, "div", { className: "pb-banner is-warn", "data-skill-note": "target-archived", text: t("skillsRestoreApproveNote") }) : null,
          proposal.autoApplyHold === "low_confidence_for_auto_apply"
            ? el(doc, "div", { className: "pb-muted", "data-skill-note": "confidence-hold", text: t("skillsHoldConfidence", { have: Number.isFinite(proposal.confidence) ? Math.round(proposal.confidence * 100) : "?", floor: Number.isFinite(proposal.autoApplyMinConfidence) ? Math.round(proposal.autoApplyMinConfidence * 100) : "?" }) })
            : null,
          el(doc, "details", { className: "pb-adv-drawer" },
            el(doc, "summary", { text: t("skillsInstructions") }),
            el(doc, "pre", { className: "pb-pre", text: proposal.instructions || "—" }),
          ),
          adminHint,
          actions.length ? el(doc, "div", { className: "pb-row" }, ...actions) : null,
        );
      }))
    : el(doc, "div", { className: "pb-empty", text: t("skillsEmpty") });

  return el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "16px" } }, header, cards, renderSkillsHostSection(doc, ctx, sw));
}

/** Host-state badges of a skill card. Empty unless the Workshop sync supplied `hostState`. */
function hostBadges(doc, proposal, st, t) {
  if (st === "pending_review" && proposal.targetArchived === true) {
    return [el(doc, "span", { className: "pb-badge is-warn", "data-skill-badge": "target-archived", text: t("skillsHostBadgeTargetArchived") })];
  }
  if (st === "active" && proposal.hostState === "archived") {
    return [el(doc, "span", { className: "pb-badge is-warn", "data-skill-badge": "archived", text: t("skillsHostBadgeArchived") })];
  }
  if (st === "active" && proposal.hostState === "missing") {
    return [el(doc, "span", { className: "pb-badge is-muted", "data-skill-badge": "missing", text: t("skillsHostBadgeMissing") })];
  }
  return [];
}

const SKILL_HOST_ACTION_KEYS = Object.freeze({ archive: "skillsHostActionArchive", restore: "skillsHostActionRestore", create: "skillsHostActionCreate", patch: "skillsHostActionPatch" });
const SKILL_HOST_ORIGIN_KEYS = Object.freeze({ plur1bus: "skillsHostOriginPlur1bus", curator: "skillsHostOriginCurator", review: "skillsHostOriginReview", agent: "skillsHostOriginAgent", user: "skillsHostOriginUser" });
const SKILL_HOST_MODE_KEYS = Object.freeze({ auto: "skillsHostModeAuto", propose: "skillsHostModePropose", off: "skillsHostModeOff" });
const SKILL_HOST_ERROR_KEYS = Object.freeze({ host_unreachable: "skillsHostErrHostUnreachable", scope_missing: "skillsHostErrScopeMissing", sync_unavailable: "skillsHostErrSyncUnavailable", bad_response: "skillsHostErrBadResponse" });
/** The host stops taking drafts at 50; the display warns from 40 on. */
const SKILL_HOST_DRAFT_WARN_AT = 40;

/**
 * 7.27.0 (S-5): the note about the Workshop curator and the skill sync, with the one-click default for installs without the
 * installer. The note comes from the server (`skillDefault.notice`); the text is the same sentence the selftest and the
 * chat status use. Everything is set with textContent / DOM nodes. Returns null when there is nothing to say.
 */
export function renderSkillDefaultBanner(doc, ctx, sw) {
  const info = sw?.skillDefault;
  if (!info || (info.notice !== "skill-curator-auto" && info.notice !== "skill-sync-off")) return null;
  const { t, canAdminAll, busyKeys, runAction, confirmAction } = ctx;
  const lead = info.notice === "skill-curator-auto";
  const offer = info.offer === true && info.dismissed !== true;
  const busy = busyKeys?.has?.("skilldefault") === true;
  const was = sw.hostMode && sw.hostMode !== "unknown" ? sw.hostMode : "auto";
  const modeText = (value) => {
    const raw = String(value ?? "").replaceAll("`", "");
    return Object.hasOwn(SKILL_HOST_MODE_KEYS, raw) ? t(SKILL_HOST_MODE_KEYS[raw]) : raw;
  };
  const lines = [
    el(doc, "div", { "data-skill-default-text": info.notice }, richText(doc, t(lead ? "skillDefaultNoticeAuto" : "skillDefaultNoticeSyncOff"))),
  ];
  if (sw.hostModeConfig && sw.hostModeObserved) {
    lines.push(el(doc, "div", { className: "pb-muted", "data-skill-default-diverge": "true" }, richText(doc, t("skillDefaultDiverge", { config: modeText(sw.hostModeConfig), host: modeText(sw.hostModeObserved) }))));
  }
  if (sw.legacyIgnored) {
    lines.push(el(doc, "div", { className: "pb-muted", "data-skill-default-legacy": "true" }, richText(doc, t("skillDefaultLegacy", { value: String(sw.legacyIgnored).replaceAll("`", "") }))));
  }
  if (offer) {
    lines.push(el(doc, "div", { className: "pb-row" },
      el(doc, "button", {
        type: "button", className: "pb-btn pb-btn-sm pb-btn-primary", "data-skill-default-action": "apply",
        disabled: !canAdminAll || busy, text: t(lead ? "skillDefaultLead" : "skillDefaultSync"),
        onClick: () => confirmAction({
          title: t(lead ? "skillDefaultLeadTitle" : "skillDefaultSyncTitle"),
          body: t(lead ? "skillDefaultLeadBody" : "skillDefaultSyncBody", { was }),
          danger: false,
          onConfirm: () => runAction("skilldefault", "skill.default.apply", { ack: "lead-default" }),
        }),
      }),
      el(doc, "button", {
        type: "button", className: "pb-btn pb-btn-sm", "data-skill-default-action": "dismiss",
        disabled: ctx.canDismissNotice !== true || busyKeys?.has?.("skilldefault:dismiss") === true, text: t("skillDefaultDismiss"),
        onClick: () => ctx.dismissSkillNotice?.(),
      }),
    ));
    if (!canAdminAll) {
      lines.push(el(doc, "div", { className: "pb-muted", "data-skill-default-admin": "true", "data-admin-required": "true" }, richText(doc, t("skillDefaultAdminRequired"))));
    }
  }
  return el(doc, "div", { className: `pb-banner ${info.dismissed === true ? "is-muted" : offer || !lead ? "is-info" : "is-warn"}`, "data-skill-default-notice": info.notice }, lines);
}

/**
 * "Im Workshop passiert": per agent the host mode, the last sync, the latest Workshop changes
 * (curator, review, agent, user, PLUR1BUS) and the drafts OpenClaw created. Rendered only when the
 * optional Workshop sync is on and delivered a `host` block; everything is set with textContent.
 */
function renderSkillsHostSection(doc, ctx, sw) {
  if (sw.hostSync?.enabled !== true) return null;
  const { t, lang, canWriteAll, canAdminAll, busyKeys, runAction, confirmAction } = ctx;
  const nowMs = Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now();
  const agents = [];
  for (const ws of Array.isArray(sw.workspaces) ? sw.workspaces : []) {
    for (const ag of Array.isArray(ws.agents) ? ws.agents : []) {
      if (ag.host) agents.push(ag);
    }
  }
  if (!agents.length) return null;
  const adminLocked = !canAdminAll;
  const blocks = agents.map((ag) => {
    const host = ag.host;
    const syncKey = `skillsync:${ag.agentId}`;
    const archivedNames = new Set(Array.isArray(host.archived) ? host.archived : []);
    const warnings = [];
    if (host.lastError) warnings.push(t(SKILL_HOST_ERROR_KEYS[host.lastError.code] || "skillsHostErrSyncUnavailable"));
    if (host.gap) warnings.push(t(host.gap.kind === "gap" ? "skillsHostGap" : "skillsHostFeedReset"));
    if ((Number(host.hostDraftCount) || 0) >= SKILL_HOST_DRAFT_WARN_AT) warnings.push(t("skillsHostQueueWarn", { n: host.hostDraftCount }));
    const events = (Array.isArray(host.events) ? host.events : []).slice(0, 20);
    const drafts = (Array.isArray(host.drafts) ? host.drafts : []).filter((draft) => draft.kind !== "plur1bus");
    const draftCards = drafts.map((draft) => {
      const draftKey = `draft:${ag.agentId}:${draft.id}`;
      const busy = busyKeys.has(draftKey);
      const stale = draft.staleAgainstLive === true;
      // Who changed the skill after the draft, from the events the sidecar holds (newest first); unknown stays generic.
      const lastChange = stale
        ? (Array.isArray(host.events) ? host.events : []).find((event) => event.skillName === draft.skillName && event.action !== "archive" && Number(event.createdAtMs) > Number(draft.createdAtMs || 0))
        : null;
      const buttons = [];
      if (canWriteAll) {
        if (draft.kind === "foreign") {
          buttons.push(el(doc, "button", {
            type: "button", className: "pb-btn pb-btn-sm pb-btn-primary", "data-draft-action": "apply",
            disabled: busy || adminLocked || !draft.rev, text: t("skillsHostApply"),
            onClick: () => confirmAction({
              title: t("skillsHostApplyTitle"),
              body: [
                t("skillsHostApplyBody", { name: draft.skillName, agent: ag.agentId }),
                stale
                  ? (lastChange
                    ? t("skillsHostApplyStaleWhenBody", { when: formatRelativeAge(lastChange.createdAtMs, nowMs, lang), who: t(SKILL_HOST_ORIGIN_KEYS[lastChange.origin] || "skillsHostOriginUser") })
                    : t("skillsHostApplyStaleBody"))
                  : "",
                archivedNames.has(draft.skillName) ? t("skillsHostApplyArchivedBody") : "",
              ].filter(Boolean).join("\n\n"),
              danger: stale,
              onConfirm: () => runAction(draftKey, "skill.draft.apply", { agent: ag.agentId, draft: draft.id, rev: draft.rev, ack: stale ? "apply-draft-overwrite" : "apply-draft" }),
            }),
          }));
        }
        buttons.push(el(doc, "button", {
          type: "button", className: "pb-btn pb-btn-sm pb-btn-danger", "data-draft-action": "discard",
          disabled: busy || adminLocked || !draft.rev, text: t("skillsHostDiscard"),
          onClick: () => confirmAction({
            title: t("skillsHostDiscardTitle"),
            body: t("skillsHostDiscardBody", { name: draft.skillName, agent: ag.agentId }),
            danger: true,
            onConfirm: () => runAction(draftKey, "skill.draft.discard", { agent: ag.agentId, draft: draft.id, rev: draft.rev, ack: "discard-draft" }),
          }),
        }));
      }
      return el(doc, "article", { className: "pb-card", "data-draft-id": draft.id },
        el(doc, "div", { className: "pb-card-head" },
          el(doc, "div", null,
            el(doc, "h3", { className: "pb-card-title", text: draft.skillName || draft.id }),
            el(doc, "div", { className: "pb-muted", text: draft.summary || "" }),
          ),
          el(doc, "div", { className: "pb-row" },
            el(doc, "span", { className: "pb-badge is-info", text: t(draft.kind === "orphan" ? "skillsHostDraftOrphan" : "skillsHostDraftForeign") }),
            stale ? el(doc, "span", { className: "pb-badge is-warn", "data-draft-badge": "stale", text: t("skillsHostDraftStale") }) : null,
          ),
        ),
        draft.rev ? null : el(doc, "div", { className: "pb-muted", text: t("skillsHostDraftNoRev") }),
        draft.excerpt
          ? el(doc, "details", { className: "pb-adv-drawer" },
            el(doc, "summary", { text: t("skillsHostExcerpt") }),
            el(doc, "pre", { className: "pb-pre", text: draft.excerpt }))
          : null,
        buttons.length ? el(doc, "div", { className: "pb-row" }, ...buttons) : null,
      );
    });
    return el(doc, "article", { className: "pb-card", "data-skills-host": ag.agentId },
      el(doc, "div", { className: "pb-card-head" },
        el(doc, "div", null,
          el(doc, "h3", { className: "pb-card-title", text: t("skillsHostAgent", { agent: ag.agentId }) }),
          // Each part is its own span so a narrow screen breaks between the parts, not inside "vor 1 h 32 min".
          el(doc, "div", { className: "pb-muted pb-num" }, [
            el(doc, "span", { "data-host-mode": host.hostMode || "unknown", text: t(SKILL_HOST_MODE_KEYS[host.hostMode] || "skillsHostModeUnknown") }),
            " · ",
            el(doc, "span", { "data-time": "sync", style: { whiteSpace: "nowrap" }, text: host.lastSyncAt ? t("skillsHostLastSync", { age: formatRelativeAge(host.lastSyncAt, nowMs, lang) }) : t("skillsHostNeverSynced") }),
            " · ",
            el(doc, "span", { text: t("skillsHostCounts", { archived: host.counts?.archived ?? 0, curator: host.counts?.curatorArchived ?? 0, drafts: host.counts?.foreignDrafts ?? 0 }) }),
          ]),
        ),
        canWriteAll
          ? el(doc, "button", {
            type: "button", className: "pb-btn pb-btn-sm", "data-skills-host-sync": ag.agentId, disabled: busyKeys.has(syncKey), text: t("skillsHostSync"),
            onClick: () => runAction(syncKey, "skill.sync", { agent: ag.agentId }),
          })
          : null,
      ),
      ...warnings.map((text) => el(doc, "div", { className: "pb-banner is-warn", "data-skills-host-warning": "true", text })),
      el(doc, "h4", { className: "pb-card-title", text: t("skillsHostEvents") }),
      events.length
        ? el(doc, "ul", { className: "pb-list", style: { margin: "0", paddingLeft: "18px" }, "data-skills-host-events": "true" }, events.map((event) => el(doc, "li", { className: "pb-text-sm" },
          el(doc, "span", { className: "pb-badge is-muted", "data-event-origin": event.origin, text: t(SKILL_HOST_ORIGIN_KEYS[event.origin] || "skillsHostOriginUser") }),
          ` ${Object.hasOwn(SKILL_HOST_ACTION_KEYS, event.action) ? t(SKILL_HOST_ACTION_KEYS[event.action]) : event.action} `,
          slugCode(doc, event.skillName),
          event.createdAtMs ? el(doc, "span", { className: "pb-muted", "data-time": "event", style: { whiteSpace: "nowrap" }, text: ` · ${formatRelativeAge(event.createdAtMs, nowMs, lang)}` }) : null,
        )))
        : el(doc, "div", { className: "pb-muted", text: t("skillsHostNoEvents") }),
      el(doc, "h4", { className: "pb-card-title", text: t("skillsHostDrafts") }),
      drafts.length ? el(doc, "div", { className: "pb-grid-2" }, draftCards) : el(doc, "div", { className: "pb-muted", text: t("skillsHostNoDrafts") }),
      canWriteAll && adminLocked && drafts.length ? el(doc, "div", { className: "pb-muted", "data-admin-required": "true" }, richText(doc, t("skillsHostAdminRequired"))) : null,
    );
  });
  return el(doc, "section", { className: "pb-panel", "data-skills-host-section": "true" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title", text: t("skillsHostTitle") }),
        el(doc, "p", { className: "pb-panel-desc", text: t("skillsHostDesc") }),
      ),
    ),
    ...blocks,
  );
}

/* --------------------------------------------------------------------------
 * 7.27.0 Embedding card: active identity, target choice (local, OpenAI, own
 * endpoint), estimate, background copy progress and job control. Rendered only
 * when the backend reports `controlUi.reembedding`; otherwise the 7.26 panels
 * stay as they were.
 * -------------------------------------------------------------------------- */
const REE_PHASE_KEYS = Object.freeze({
  copy: "reePhaseCopy", delta: "reePhaseDelta", freeze: "reePhaseFreeze", validate: "reePhaseValidate", ready: "reePhaseReady", failed: "reePhaseFailed",
});
const REE_UNFINISHED = new Set(["planned", "confirmed", "running", "validating", "ready_to_switch"]);

export function shortFingerprint(value) {
  const hash = typeof value === "string" ? value.split(":").pop() : "";
  return hash ? hash.slice(0, 12) : "—";
}

function formatDurationMs(ms, lang) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} min`;
  const hours = Math.round(minutes / 6) / 10;
  return `${hours.toLocaleString(lang === "de" ? "de-DE" : "en-US")} h`;
}

/** The draft target the form holds, filled from the catalog where the operator has not chosen yet. */
export function resolveReembeddingDraft(draft, reemb) {
  const targets = Array.isArray(reemb?.targets) ? reemb.targets : [];
  const locals = targets.filter((entry) => entry.kind === "local");
  const remotes = targets.filter((entry) => entry.kind === "remote");
  const kind = ["local", "openai", "endpoint"].includes(draft?.kind) ? draft.kind : "local";
  const out = { kind, probe: draft?.probe === true, apiKeyEnv: draft?.apiKeyEnv || "", baseUrl: draft?.baseUrl || "" };
  if (kind === "local") {
    out.profile = draft?.profile && locals.some((entry) => entry.id === draft.profile)
      ? draft.profile
      : (locals.find((entry) => entry.current !== true) || locals[0])?.id || "";
    const entry = locals.find((candidate) => candidate.id === out.profile);
    return { ...out, provider: "local-transformers", model: entry?.model || "", dimensions: entry?.dimensions ?? null, current: entry?.current === true };
  }
  if (kind === "openai") {
    const model = draft?.model && remotes.some((entry) => entry.model === draft.model) ? draft.model : remotes[0]?.model || "";
    const entry = remotes.find((candidate) => candidate.model === model);
    const wanted = Number.parseInt(draft?.dimensions, 10);
    const dimensions = Number.isSafeInteger(wanted) && wanted > 0 && entry?.dimensionMode !== "fixed" ? wanted : (entry?.defaultDimensions ?? null);
    return { ...out, provider: "openai", model, dimensions, entry, current: entry?.current === true && dimensions === (reemb?.activeDimensions ?? null) };
  }
  const wanted = Number.parseInt(draft?.dimensions, 10);
  return { ...out, provider: "openai-compatible", model: String(draft?.model || "").trim(), dimensions: Number.isSafeInteger(wanted) && wanted > 0 ? wanted : null, current: false };
}

/** Form fields (snake_case, as the action expects them) for a resolved draft. */
export function reembeddingDraftPayload(draft) {
  if (draft.kind === "local") return { profile: draft.profile };
  if (draft.kind === "openai") {
    return { provider: "openai", model: draft.model, ...(draft.dimensions ? { dimensions: draft.dimensions } : {}) };
  }
  return {
    provider: "openai-compatible",
    model: draft.model,
    ...(draft.dimensions ? { dimensions: draft.dimensions } : {}),
    ...(draft.apiKeyEnv.trim() ? { api_key_env: draft.apiKeyEnv.trim() } : {}),
    ...(draft.baseUrl.trim() ? { base_url: draft.baseUrl.trim() } : {}),
  };
}

function estimateMatchesDraft(estimate, draft) {
  const target = estimate?.target;
  if (!target || !draft) return false;
  return target.provider === draft.provider && target.model === draft.model
    && (draft.dimensions === null || draft.dimensions === target.dimensions);
}

function renderReembeddingEstimate(doc, estimate, { t, lang }) {
  const totals = estimate.totals || {};
  const price = estimate.price || {};
  const priceText = price.known === true
    ? (price.amount === 0 ? t("reePriceLocal") : `${price.currency || "USD"} ${formatNumber(price.amount, lang)}`)
    : t("reePriceUnknown");
  const duration = estimate.duration?.estimatedMs ? formatDurationMs(estimate.duration.estimatedMs, lang) : t("reeDurationUnknown");
  return el(doc, "article", { className: "pb-card", "data-reembedding-estimate": "true" },
    el(doc, "h3", { className: "pb-card-title", text: t("reeEstimateTitle") }),
    el(doc, "dl", { className: "pb-dl" },
      el(doc, "dt", { text: t("reeRows") }), el(doc, "dd", { className: "pb-num", text: formatNumber(totals.rows, lang) }),
      el(doc, "dt", { text: t("reeTokens") }), el(doc, "dd", { className: "pb-num", text: formatNumber(totals.tokens, lang) }),
      el(doc, "dt", { text: t("reePrice") }), el(doc, "dd", { text: priceText }),
      el(doc, "dt", { text: t("reeDisk") }), el(doc, "dd", { text: `${formatBytes(totals.requiredFreeBytes, lang)} / ${formatBytes(totals.freeBytes, lang)}` }),
      el(doc, "dt", { text: t("reeDuration") }), el(doc, "dd", { text: duration }),
    ),
    Array.isArray(estimate.warnings) ? estimate.warnings.map((warning) => el(doc, "div", { className: "pb-muted pb-text-sm", text: warning })) : null,
  );
}

function renderReembeddingProgress(doc, progress, { t, lang, reemb }) {
  if (!progress) return null;
  const phaseKey = REE_PHASE_KEYS[progress.phase];
  const rows = [
    [t("reePhase"), `${phaseKey ? t(phaseKey) : (progress.phase || "—")}${progress.paused ? ` (${t("reePaused")})` : ""}`],
    [t("lblProgress"), `${formatNumber(progress.rowsDone, lang)} / ${formatNumber(progress.rowsTotal, lang)}${Number.isFinite(progress.percent) ? ` (${Math.round(progress.percent)} %)` : ""}`],
  ];
  if (Number.isFinite(progress.pass) && progress.pass > 0) rows.push([t("reePass"), String(progress.pass)]);
  if (Number.isFinite(progress.rowsPerSec) && progress.rowsPerSec > 0) rows.push([t("reeSpeed"), `${formatNumber(Math.round(progress.rowsPerSec * 10) / 10, lang)} / s`]);
  if (Number.isFinite(progress.etaMs) && progress.etaMs > 0) rows.push([t("reeEta"), formatDurationMs(progress.etaMs, lang)]);
  if (Number.isFinite(progress.changes) && progress.changes > 0) rows.push([t("reeChanges"), formatNumber(progress.changes, lang)]);
  return el(doc, "div", { "data-reembedding-progress": "true", style: { display: "flex", flexDirection: "column", gap: "8px" } },
    el(doc, "h3", { className: "pb-card-title", text: t("reeProgressTitle") }),
    el(doc, "dl", { className: "pb-dl" }, rows.map(([label, value]) => [el(doc, "dt", { text: label }), el(doc, "dd", { className: "pb-num", text: value })])),
    Number(progress.rowsTotal) > 0 ? renderProgress(doc, progress.rowsDone, progress.rowsTotal, progress.paused ? "is-warn" : "") : null,
  );
}

export function renderEmbeddingCard(doc, ctx) {
  const { status, controlUi, state, setState, t, lang, canWriteAll, canAdminAll, busyKeys, runAction, confirmAction } = ctx;
  const reemb = controlUi?.reembedding;
  if (!reemb || typeof reemb !== "object") return null;
  const caps = reemb.capabilities || {};
  const embedding = status.providers?.embedding || {};
  const migration = status.reembeddingWorkflow?.migration || null;
  const record = migration?.id && Array.isArray(reemb.migrations) ? reemb.migrations.find((entry) => entry.id === migration.id) : null;
  const migState = migration?.state || null;
  const currentDraft = () => resolveReembeddingDraft(state.reDraft, { ...reemb, activeDimensions: embedding.dimensions ?? null });
  const draft = currentDraft();
  const estimateOk = estimateMatchesDraft(reemb.estimate, draft);
  const busy = busyKeys.has("reembed");
  // Typing keeps the page (a render per keystroke would move the caret), so the controls that depend on the draft follow in place.
  const patchDraft = (patch, silent = false) => {
    setState({ reDraft: { ...(state.reDraft || {}), ...patch } }, silent ? { silent: true } : {});
    if (silent) syncTargetControls();
  };
  const locals = (reemb.targets || []).filter((entry) => entry.kind === "local");
  const remotes = (reemb.targets || []).filter((entry) => entry.kind === "remote");
  const canTarget = canAdminAll && (caps.estimate || caps.run);

  const identity = el(doc, "dl", { className: "pb-dl", "data-reembedding-identity": "true" },
    el(doc, "dt", { text: t("lblProvider") }), el(doc, "dd", null, el(doc, "code", { text: embedding.provider || "—" })),
    el(doc, "dt", { text: t("lblModel") }), el(doc, "dd", { text: embedding.model || "—" }),
    el(doc, "dt", { text: t("reeDimensions") }), el(doc, "dd", { className: "pb-num", text: embedding.dimensions ?? "—" }),
    el(doc, "dt", { text: t("reeFingerprint") }), el(doc, "dd", null, el(doc, "code", { text: shortFingerprint(embedding.fingerprint) })),
  );

  const field = (label, control, hint) => el(doc, "label", { className: "pb-setting-row" },
    el(doc, "span", { className: "pb-setting-label", text: label }), control,
    hint ? el(doc, "span", { className: "pb-setting-help", text: hint }) : null);
  const fields = [];
  if (draft.kind === "local") {
    fields.push(field(t("reeProfile"), el(doc, "select", {
      className: "pb-select", "aria-label": t("reeProfile"), disabled: busy,
      onChange: (e) => patchDraft({ profile: e.target.value }),
    }, locals.map((entry) => el(doc, "option", {
      value: entry.id, selected: entry.id === draft.profile,
      text: `${entry.id} (${entry.dimensions}d)${entry.current ? " *" : ""}`,
    })))));
  } else if (draft.kind === "openai") {
    fields.push(field(t("reeModel"), el(doc, "select", {
      className: "pb-select", "aria-label": t("reeModel"), disabled: busy,
      onChange: (e) => patchDraft({ model: e.target.value, dimensions: "" }),
    }, remotes.map((entry) => el(doc, "option", { value: entry.model, selected: entry.model === draft.model, text: entry.model })))));
    const entry = draft.entry;
    if (entry && entry.dimensionMode !== "fixed") {
      fields.push(field(t("reeDimensions"), el(doc, "input", {
        type: "number", className: "pb-input pb-num", min: "1", max: String(entry.maxDimensions || 4096), step: "1",
        value: draft.dimensions ?? "", "aria-label": t("reeDimensions"), disabled: busy,
        onInput: (e) => patchDraft({ dimensions: e.target.value }, true),
      })));
    }
  } else {
    fields.push(field(t("reeBaseUrl"), el(doc, "input", {
      type: "url", className: "pb-input", placeholder: "https://embeddings.example.com/v1", value: draft.baseUrl,
      "aria-label": t("reeBaseUrl"), disabled: busy, onInput: (e) => patchDraft({ baseUrl: e.target.value }, true),
      // The egress step depends on the host: show it once the field is left (a render per keystroke would drop the focus).
      onChange: (e) => patchDraft({ baseUrl: e.target.value }),
    })));
    fields.push(field(t("reeModel"), el(doc, "input", {
      type: "text", className: "pb-input", value: draft.model, "aria-label": t("reeModel"), disabled: busy,
      onInput: (e) => patchDraft({ model: e.target.value }, true),
    })));
    fields.push(field(t("reeDimensions"), el(doc, "input", {
      type: "number", className: "pb-input pb-num", min: "1", step: "1", value: draft.dimensions ?? "",
      "aria-label": t("reeDimensions"), disabled: busy, onInput: (e) => patchDraft({ dimensions: e.target.value }, true),
    })));
    fields.push(field(t("reeApiKeyEnv"), el(doc, "input", {
      type: "text", className: "pb-input", placeholder: "EMBEDDING_API_KEY", value: draft.apiKeyEnv,
      "aria-label": t("reeApiKeyEnv"), disabled: busy, onInput: (e) => patchDraft({ apiKeyEnv: e.target.value }, true),
    }), t("reeApiKeyEnvHint")));
  }

  // 7.27.0: an own address needs a per-host acknowledgement before probe and plan (server-enforced; this card only offers it).
  const egressOf = (target) => {
    let host = null;
    if (target.kind === "endpoint" && target.baseUrl.trim()) {
      try { host = new URL(target.baseUrl.trim()).host.toLowerCase(); } catch { host = null; }
    }
    const acked = host !== null && Array.isArray(reemb.egress) && reemb.egress.some((entry) => String(entry.host).toLowerCase() === host);
    return { host, acked, blocked: host !== null && !acked };
  };
  const { host: egressHost, acked: egressAcked, blocked: egressBlocked } = egressOf(draft);
  const egressNode = canTarget && caps.egress && egressHost
    ? el(doc, "div", { className: "pb-row", "data-reembedding-egress": egressAcked ? "acknowledged" : "required", style: { flexDirection: "column", alignItems: "flex-start", gap: "6px" } },
        el(doc, "strong", { text: t("reeEgressTitle") }),
        el(doc, "div", { className: "pb-muted pb-text-sm", text: egressAcked ? t("reeEgressOk", { host: egressHost }) : t("reeEgressBody", { host: egressHost }) }),
        el(doc, "button", {
          type: "button", className: `pb-btn${egressAcked ? "" : " pb-btn-primary"}`, disabled: busy,
          text: egressAcked ? t("reeEgressRevokeBtn") : t("reeEgressAckBtn"),
          onClick: () => confirmAction({
            title: egressAcked ? t("reeEgressRevokeBtn") : t("reeEgressConfirmTitle"),
            body: egressAcked ? t("reeEgressConfirmRevokeBody", { host: egressHost }) : t("reeEgressConfirmBody", { host: egressHost }),
            danger: egressAcked,
            onConfirm: () => runAction("reembed", egressAcked ? "reembedding.egress.revoke" : "reembedding.egress.ack", { base_url: draft.baseUrl.trim(), ...(egressAcked ? {} : { acknowledge: "yes" }) }),
          }),
        }),
      )
    : null;

  const planBlocked = (target) => busy || target.current || egressOf(target).blocked
    || (caps.estimate && !estimateMatchesDraft(reemb.estimate, target));
  const estimateBtn = caps.estimate
    ? el(doc, "button", {
        type: "button", className: "pb-btn", disabled: busy || !draft.model,
        text: t("reeEstimateBtn"),
        onClick: () => {
          const target = currentDraft();
          runAction("reembed", "reembedding.estimate", {
            ...reembeddingDraftPayload(target),
            ...(target.probe && !egressOf(target).blocked && target.kind !== "local" ? { probe: "yes" } : {}),
          });
        },
      })
    : null;
  const planBtn = caps.run && (!migration?.id || !REE_UNFINISHED.has(migState))
    ? el(doc, "button", {
        type: "button", className: "pb-btn pb-btn-primary",
        disabled: planBlocked(draft),
        text: t("reePlanBtn"),
        onClick: () => runAction("reembed", "reembedding.plan", reembeddingDraftPayload(currentDraft())),
      })
    : null;
  const estimateHint = caps.estimate
    ? el(doc, "div", { className: "pb-muted pb-text-sm", text: estimateOk ? "" : t("reeEstimateFirst") })
    : null;
  const estimateNode = reemb.estimate && estimateOk ? renderReembeddingEstimate(doc, reemb.estimate, { t, lang }) : null;
  function syncTargetControls() {
    const target = currentDraft();
    const matches = estimateMatchesDraft(reemb.estimate, target);
    if (estimateBtn) estimateBtn.disabled = busy || !target.model;
    if (planBtn) planBtn.disabled = Boolean(planBlocked(target));
    if (estimateHint) estimateHint.textContent = matches ? "" : t("reeEstimateFirst");
    if (estimateNode) estimateNode.style.display = matches ? "" : "none";
  }

  const targetForm = canTarget
    ? el(doc, "article", { className: "pb-card", "data-reembedding-target": "true" },
        el(doc, "h3", { className: "pb-card-title", text: t("reeTargetTitle") }),
        renderSegmented(doc, {
          ariaLabel: t("reeTargetTitle"), value: draft.kind, disabled: busy,
          options: [{ value: "local", label: t("reeKindLocal") }, { value: "openai", label: t("reeKindOpenai") }, { value: "endpoint", label: t("reeKindEndpoint") }],
          onChange: (kind) => patchDraft({ kind }),
        }),
        fields,
        egressNode,
        draft.kind !== "local"
          ? el(doc, "label", { className: "pb-checkbox-label" },
              el(doc, "input", { type: "checkbox", checked: draft.probe && !egressBlocked, disabled: busy || egressBlocked, onChange: (e) => patchDraft({ probe: e.target.checked }) }),
              t("reeProbe"))
          : null,
        draft.current ? el(doc, "div", { className: "pb-muted", text: t("reeCurrentTarget") }) : null,
        el(doc, "div", { className: "pb-row" },
          estimateBtn,
          planBtn,
        ),
        egressBlocked && egressNode ? el(doc, "div", { className: "pb-muted pb-text-sm", text: t("reeEgressBlocked") }) : null,
        estimateHint,
      )
    : null;

  // Job controls for the current migration.
  const jobButtons = [];
  const progress = reemb.progress;
  if (canAdminAll && migration?.id) {
    const id = migration.id;
    const button = (text, onClick, extra = {}) => el(doc, "button", {
      type: "button", className: `pb-btn${extra.primary ? " pb-btn-primary" : ""}${extra.danger ? " pb-btn-danger" : ""}`,
      disabled: busy || extra.disabled === true, text, onClick,
    });
    const runLabel = migState === "planned" || migState === "confirmed" ? t("reeRunBtn") : t("reeResumeBtn");
    const askRun = () => confirmAction({
      title: t("reeConfirmRunTitle"),
      body: t("reeConfirmRunBody", {
        target: `${record?.target?.model || "—"} (${record?.target?.dimensions ?? migration.targetDimensions ?? "?"}d)`,
        price: reemb.estimate?.price?.known === true && estimateMatchesDraft(reemb.estimate, record?.target) ? (reemb.estimate.price.amount === 0 ? t("reePriceLocal") : `${reemb.estimate.price.currency || "USD"} ${formatNumber(reemb.estimate.price.amount, lang)}`) : t("reePriceUnknown"),
      }),
      danger: false,
      onConfirm: () => runAction("reembed", "reembedding.run", { migration: id }),
    });
    const askCancel = () => confirmAction({
      title: t("reeConfirmCancelTitle"), body: t("reeConfirmCancelBody", { id }), danger: true,
      onConfirm: () => runAction("reembed", "reembedding.cancel", { migration: id }),
    });
    if (REE_UNFINISHED.has(migState)) {
      if (caps.run && ["planned", "confirmed"].includes(migState)) jobButtons.push(button(runLabel, askRun, { primary: true }));
      if (caps.run && ["running", "validating"].includes(migState)) {
        if (reemb.active && !progress?.paused) {
          if (caps.pause) jobButtons.push(button(t("reePauseBtn"), () => runAction("reembed", "reembedding.pause", { migration: id })));
        } else {
          jobButtons.push(button(runLabel, askRun, { primary: true }));
        }
      }
      if (migState === "ready_to_switch" && caps.catchup) {
        jobButtons.push(button(t("reeCatchUpBtn"), () => confirmAction({
          title: t("reeConfirmCatchUpTitle"), body: t("reeConfirmCatchUpBody", { id }), danger: false,
          onConfirm: () => runAction("reembed", "reembedding.catchup", { migration: id }),
        })));
      }
      if (migState === "ready_to_switch") {
        jobButtons.push(button(t("embSwitchBtn"), () => confirmAction({
          title: t("embConfirmSwitchTitle"),
          body: t("embConfirmSwitchBody", { id, dims: migration.targetDimensions ?? "?" }),
          danger: false,
          onConfirm: () => runAction("reembed", "reembedding.switch", { migration: id }),
        }), { primary: true }));
      }
      if (caps.cancel) jobButtons.push(button(t("reeCancelBtn"), askCancel, { danger: true }));
    } else if (["failed", "cancelled", "rolled_back"].includes(migState) && caps.discard) {
      jobButtons.push(button(t("reeDiscardBtn"), () => confirmAction({
        title: t("reeConfirmDiscardTitle"), body: t("reeConfirmDiscardBody", { id }), danger: true,
        onConfirm: () => runAction("reembed", "reembedding.discard", { migration: id }),
      }), { danger: true }));
    } else if (migState === "completed" && caps.switchback && record?.targetActive) {
      const acknowledged = state.reAckLostWrites === id;
      jobButtons.push(el(doc, "label", { className: "pb-checkbox-label" },
        el(doc, "input", { type: "checkbox", checked: acknowledged, disabled: busy, onChange: (e) => setState({ reAckLostWrites: e.target.checked ? id : null }) }),
        t("reeAckLostWrites")));
      jobButtons.push(button(t("reeSwitchBackBtn"), () => confirmAction({
        title: t("reeConfirmSwitchBackTitle"), body: t("reeConfirmSwitchBackBody", { id }), danger: true,
        onConfirm: () => runAction("reembed", "reembedding.switchback", { migration: id, acknowledge: "yes" }),
      }), { danger: true, disabled: !acknowledged }));
    }
  }

  const neoNode = renderReembeddingNeo(doc, ctx, { reemb, caps, migration, migState, busy });
  const cleanupNode = renderReembeddingCleanup(doc, ctx, { reemb, caps, busy });
  const adminNotice = !canAdminAll && canWriteAll
    ? el(doc, "div", { className: "pb-banner is-info", role: "status", "data-admin-required": "true" }, richText(doc, t("embAdminRequired")))
    : null;
  const history = Array.isArray(reemb.migrations) ? reemb.migrations.filter((entry) => entry.id !== migration?.id).slice(-4).reverse() : [];

  return el(doc, "section", { className: "pb-panel", "data-reembedding-card": "true" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title", text: t("reeCardTitle") }),
        el(doc, "p", { className: "pb-panel-desc", text: t("reeCardDesc") }),
      ),
      renderBadge(doc, migState || "current", lang),
    ),
    el(doc, "h3", { className: "pb-card-title", text: t("reeActiveTitle") }),
    identity,
    targetForm,
    estimateNode,
    renderReembeddingProgress(doc, progress, { t, lang, reemb }),
    neoNode,
    migration?.failureCode ? el(doc, "div", { className: "pb-banner is-danger", text: t("embFailureCode", { code: migration.failureCode }) }) : null,
    record?.error?.message ? el(doc, "div", { className: "pb-muted pb-text-sm", text: record.error.message }) : null,
    adminNotice,
    jobButtons.length ? el(doc, "div", { className: "pb-row", "data-reembedding-controls": "true" }, ...jobButtons) : null,
    history.length
      ? el(doc, "details", { className: "pb-adv-drawer" },
          el(doc, "summary", { text: t("reeHistoryTitle") }),
          el(doc, "ul", { className: "pb-choice-list" }, history.map((entry) => el(doc, "li", { className: "pb-choice-item" },
            el(doc, "code", { text: entry.id }),
            el(doc, "span", { className: "pb-muted", text: `${entry.source?.model || "—"} → ${entry.target?.model || "—"}` }),
            renderBadge(doc, entry.state, lang),
          ))),
        )
      : null,
    cleanupNode,
  );
}

const REE_NEO_STATE_KEYS = Object.freeze({
  pending: "reeNeoStatePending", running: "reeNeoStateRunning", paused: "reeNeoStatePaused",
  complete: "reeNeoStateComplete", skipped: "reeNeoStateSkipped", failed: "reeNeoStateFailed",
});

/** Neo step of the Embedding card: status and progress for everyone, start, pause and skip for operator.admin. */
function renderReembeddingNeo(doc, ctx, { reemb, caps, migration, migState, busy }) {
  const { t, lang, canAdminAll, runAction, confirmAction } = ctx;
  const neo = reemb.neo;
  if (!neo || typeof neo !== "object" || !migration?.id) return null;
  const id = migration.id;
  const unfinished = REE_UNFINISHED.has(migState);
  if (!unfinished && neo.state === "pending") return null;
  const stateKey = REE_NEO_STATE_KEYS[neo.state];
  const rows = [[t("reeNeoState"), `${stateKey ? t(stateKey) : neo.state}${neo.adopted ? ` (${t("reeNeoAdopted")})` : ""}`]];
  if (Number(neo.rowsTotal) > 0) rows.push([t("lblProgress"), `${formatNumber(neo.rowsDone, lang)} / ${formatNumber(neo.rowsTotal, lang)}${Number.isFinite(neo.percent) ? ` (${Math.round(neo.percent)} %)` : ""}`]);
  if (Number.isFinite(neo.rowsPerSec) && neo.rowsPerSec > 0) rows.push([t("reeSpeed"), `${formatNumber(Math.round(neo.rowsPerSec * 10) / 10, lang)} / s`]);
  if (Number.isFinite(neo.etaMs) && neo.etaMs > 0) rows.push([t("reeEta"), formatDurationMs(neo.etaMs, lang)]);
  const button = (text, onClick, extra = {}) => el(doc, "button", {
    type: "button", className: `pb-btn${extra.primary ? " pb-btn-primary" : ""}`, disabled: busy, text, onClick,
  });
  const buttons = [];
  if (canAdminAll && caps.neo && unfinished && !neo.adopted && neo.state !== "skipped") {
    if (neo.active) {
      buttons.push(button(t("reeNeoPauseBtn"), () => runAction("reembed", "reembedding.neopause", { migration: id })));
    } else if (neo.state !== "complete") {
      buttons.push(button(neo.state === "pending" ? t("reeNeoRunBtn") : t("reeNeoResumeBtn"), () => confirmAction({
        title: t("reeConfirmNeoRunTitle"), body: t("reeConfirmNeoRunBody"), danger: false,
        onConfirm: () => runAction("reembed", "reembedding.neorun", { migration: id }),
      }), { primary: true }));
    }
    if (!neo.active && neo.state !== "complete") {
      buttons.push(button(t("reeNeoSkipBtn"), () => confirmAction({
        title: t("reeConfirmNeoSkipTitle"), body: t("reeConfirmNeoSkipBody", { id }), danger: true,
        onConfirm: () => runAction("reembed", "reembedding.neoskip", { migration: id, acknowledge: "yes" }),
      })));
    }
  }
  const workspaces = Array.isArray(neo.workspaces) ? neo.workspaces : [];
  return el(doc, "div", { "data-reembedding-neo": "true", style: { display: "flex", flexDirection: "column", gap: "8px" } },
    el(doc, "h3", { className: "pb-card-title", text: t("reeNeoTitle") }),
    el(doc, "p", { className: "pb-muted pb-text-sm", text: t("reeNeoDesc") }),
    el(doc, "dl", { className: "pb-dl" }, rows.map(([label, value]) => [el(doc, "dt", { text: label }), el(doc, "dd", { className: "pb-num", text: value })])),
    Number(neo.rowsTotal) > 0 ? renderProgress(doc, neo.rowsDone, neo.rowsTotal, neo.state === "paused" ? "is-warn" : "") : null,
    workspaces.length
      ? el(doc, "ul", { className: "pb-choice-list" }, workspaces.map((w) => el(doc, "li", { className: "pb-choice-item pb-text-sm", text: t("reeNeoWorkspace", {
          name: w.name, done: w.done ?? 0, total: w.total ?? 0, behavior: w.behavior ?? 0, turn: w.turn ?? 0, stale: w.stale ?? 0, missing: w.missing ?? 0,
        }) })))
      : null,
    neo.error?.message ? el(doc, "div", { className: "pb-banner is-danger", text: neo.error.message }) : null,
    buttons.length ? el(doc, "div", { className: "pb-row", "data-reembedding-neo-controls": "true" }, ...buttons) : null,
  );
}

/** Cleanup of unused generation folders: dry run and confirmed delete (operator.admin), plus the last report. */
function renderReembeddingCleanup(doc, ctx, { reemb, caps, busy }) {
  const { t, lang, state, setState, canAdminAll, runAction, confirmAction } = ctx;
  const report = reemb.cleanup && typeof reemb.cleanup === "object" ? reemb.cleanup : null;
  if (!(canAdminAll && caps.cleanup) && !report) return null;
  const list = (entries, total) => (entries.length
    ? el(doc, "ul", { className: "pb-choice-list" }, entries.map((entry) => el(doc, "li", { className: "pb-choice-item pb-text-sm" },
        el(doc, "code", { text: entry.generation }),
        el(doc, "span", { className: "pb-muted", text: `${formatBytes(entry.bytes, lang)}${Number.isFinite(entry.ageDays) ? `, ${entry.ageDays} d` : ""}` }))))
    : el(doc, "div", { className: "pb-muted pb-text-sm", text: total === 0 ? t("reeCleanupNone") : "" }));
  let reportNode = null;
  if (report) {
    const keptText = Object.entries(report.kept || {}).map(([reason, count]) => `${reason}: ${count}`).join(", ") || t("reeCleanupNone");
    reportNode = el(doc, "div", { "data-reembedding-cleanup-report": "true", style: { display: "flex", flexDirection: "column", gap: "6px" } },
      el(doc, "h4", { className: "pb-card-title", text: report.dryRun ? t("reeCleanupDryTitle") : t("reeCleanupDoneTitle") }),
      el(doc, "div", { className: "pb-text-sm", text: report.dryRun ? t("reeCleanupCandidates") : t("reeCleanupRemoved") }),
      report.dryRun ? list(report.candidates || [], report.candidateCount) : list(report.removed || [], report.removedCount),
      Array.isArray(report.failed) && report.failed.length
        ? el(doc, "div", { className: "pb-banner is-danger", text: `${t("reeCleanupFailed")}: ${report.failed.map((entry) => `${entry.generation} (${entry.code || "?"})`).join(", ")}` })
        : null,
      el(doc, "div", { className: "pb-muted pb-text-sm", text: `${t("reeCleanupKept")}: ${keptText}` }),
    );
  }
  const graceInput = el(doc, "input", {
    type: "number", className: "pb-input pb-num", min: "0", max: "3650", step: "1", required: true, value: state.reGraceDays ?? "14",
    "aria-label": t("reeGraceDays"), disabled: busy,
    onInput: (e) => setState({ reGraceDays: e.target.value }, { silent: true }),
  });
  // Read at click time. An unusable value stops here: the default must not silently replace it for a deletion.
  const withGraceDays = (use) => {
    if (typeof graceInput.reportValidity === "function" && !graceInput.reportValidity()) return;
    const days = String(graceInput.value).trim() === "" ? NaN : Number(graceInput.value);
    if (Number.isInteger(days) && days >= 0 && days <= 3650) use(String(days));
  };
  const controls = canAdminAll && caps.cleanup
    ? el(doc, "div", { className: "pb-row", "data-reembedding-cleanup-controls": "true" },
        el(doc, "label", { className: "pb-setting-row" },
          el(doc, "span", { className: "pb-setting-label", text: t("reeGraceDays") }),
          graceInput),
        el(doc, "button", {
          type: "button", className: "pb-btn", disabled: busy, text: t("reeCleanupDryBtn"),
          onClick: () => withGraceDays((days) => runAction("reembed", "reembedding.cleanup", { grace_days: days })),
        }),
        el(doc, "button", {
          type: "button", className: "pb-btn pb-btn-danger", disabled: busy || !(report && report.dryRun && report.candidateCount > 0), text: t("reeCleanupApplyBtn"),
          onClick: () => withGraceDays((days) => confirmAction({
            title: t("reeConfirmCleanupTitle"), body: t("reeConfirmCleanupBody", { days }), danger: true,
            onConfirm: () => runAction("reembed", "reembedding.cleanup", { grace_days: days, apply: "yes", acknowledge: "yes" }),
          })),
        }))
    : null;
  return el(doc, "div", { "data-reembedding-cleanup": "true", style: { display: "flex", flexDirection: "column", gap: "8px" } },
    el(doc, "h3", { className: "pb-card-title", text: t("reeCleanupTitle") }),
    el(doc, "p", { className: "pb-muted pb-text-sm", text: t("reeCleanupDesc") }),
    controls,
    reportNode,
  );
}

/* --------------------------------------------------------------------------
 * VIEW 5: Embeddings & Migration
 * -------------------------------------------------------------------------- */
/* --------------------------------------------------------------------------
 * Card "Local instance" (7.27.0): purposes, endpoints, local fallback.
 * Data comes from plur1bus.instance.status (state.instance); every change is an
 * admin-tier instance.* action. The card exists only while the status carries
 * `localInference`, i.e. while a localInference block is configured.
 * -------------------------------------------------------------------------- */
const INSTANCE_USES = Object.freeze([
  ["decision", "instUseDecision"], ["embeddingTarget", "instUseEmbeddingTarget"], ["mediaEmbedding", "instUseMediaEmbedding"],
  ["imageDescription", "instUseImageDescription"],
]);
const INSTANCE_MODES = Object.freeze([["off", "instModeOff"], ["auto", "instModeAuto"], ["gpu", "instModeGpu"], ["local", "instModeLocal"]]);
const INSTANCE_BADGE_STATE = Object.freeze({
  healthy: "ok", degraded: "degraded", down: "failed", blocked: "blocked", disabled: "disabled", probing: "validating", unknown: "unknown",
});
const INSTANCE_ENDPOINT_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** Host part of an address as the dashboard shows it for the egress confirmation; "" when it is no address. */
export function instanceHostOf(baseUrl) {
  try {
    const url = new URL(String(baseUrl || "").trim());
    return /^https?:$/.test(url.protocol) ? url.host : "";
  } catch {
    return "";
  }
}

/**
 * Add-form draft to the strictly typed payload of `instance.add`. Returns null while id or address are missing or
 * malformed. Only the name of a key variable is carried, never a key.
 */
export function instanceAddPayload(draft) {
  const d = draft || {};
  const id = String(d.id || "").trim();
  const baseUrl = String(d.baseUrl || "").trim();
  if (!INSTANCE_ENDPOINT_ID.test(id) || !instanceHostOf(baseUrl)) return null;
  const payload = { id, baseUrl };
  for (const [key, name] of [["label", "label"], ["backend", "backend"], ["model", "model"], ["apiKeyEnv", "apiKeyEnv"], ["embeddingProfile", "embeddingProfile"], ["modelSha256", "modelSha256"]]) {
    const value = String(d[key] ?? "").trim();
    if (value) payload[name] = value;
  }
  for (const key of ["priority", "timeoutMs"]) {
    const value = String(d[key] ?? "").trim();
    if (value) {
      if (!/^\d{1,9}$/.test(value)) return null;
      payload[key] = value;
    }
  }
  if (d.acknowledge === true) payload.acknowledge = "yes";
  return payload;
}

export function renderInstanceCard(doc, ctx) {
  const { status, state, setState, t, lang, canAdminAll, busyKeys, runAction, confirmAction } = ctx;
  const blockInStatus = Boolean(status?.localInference) && typeof status.localInference === "object";
  // 7.27.0 (F6): without a localInference block the card exists for admins only (empty state with the add form), so the
  // first endpoint can be set up in the GUI. Everyone else sees nothing, as before.
  if (!blockInStatus && canAdminAll !== true) return null;
  const raw = state.instance?.data || null;
  const configured = blockInStatus || raw?.configured === true;
  const head = el(doc, "div", { className: "pb-panel-head" },
    el(doc, "div", null,
      el(doc, "h2", { className: "pb-panel-title", text: t("instTitle") }),
      el(doc, "p", { className: "pb-panel-desc", text: t("instDesc") })),
  );
  const root = (...children) => el(doc, "section", { className: "pb-panel", "data-instance-card": "true" }, head, ...children);
  if (!raw) {
    return root(el(doc, "div", { className: "pb-empty", text: state.instance?.error ? t("instUnavailable") : t("instLoading") }));
  }
  const emptyState = !configured;
  const inst = raw.instance || {};
  const uses = inst.uses || {};
  const endpoints = Array.isArray(inst.endpoints) ? inst.endpoints : [];
  const profiles = Array.isArray(inst.profiles) ? inst.profiles : [];
  const chosen = inst.chosen || {};
  const slotLabel = (slot) => ({ chat: t("instSlotChat"), embedding: t("instSlotEmbedding"),
    media: t("instSlotMedia"), vision: t("instSlotVision") })[slot];
  const chosenOf = (use) => {
    const ids = new Set(Object.entries(chosen).filter(([key, id]) => key.startsWith(`${use}:`) && typeof id === "string")
      .map(([, id]) => id));
    return [...ids].map(id => endpoints.find(endpoint => endpoint.id === id)?.label ||
      (id.startsWith("local:") ? slotLabel(id.slice(6)) : id)).join(", ") || "—";
  };
  const busyAny = [...busyKeys].some((key) => String(key).startsWith("inst:"));
  const act = (key, action, payload) => runAction(`inst:${key}`, action, payload);
  const button = (text, onClick, extra = {}) => el(doc, "button", {
    type: "button", className: `pb-btn pb-btn-sm${extra.primary ? " pb-btn-primary" : ""}${extra.danger ? " pb-btn-danger" : ""}`,
    disabled: !canAdminAll || busyAny || extra.disabled === true, text, onClick,
  });
  const chip = (text, note) => el(doc, "span", { className: "pb-chip", title: note || null },
    text, note ? el(doc, "span", { className: "pb-chip-note", text: ` (${note})` }) : null);

  // 1. Purposes.
  // imageDescription has a row only once it is configured, so the table stays as before without it.
  const usesRows = INSTANCE_USES.filter(([use]) => use !== "imageDescription" || uses.imageDescription !== undefined).map(([use, labelKey]) => {
    const select = el(doc, "select", {
      className: "pb-select", "aria-label": t(labelKey), "data-instance-use": use, disabled: !canAdminAll || busyAny,
      onChange: (event) => {
        const mode = event.target.value;
        if (mode !== uses[use]) act(`use-${use}`, "instance.use", { use, mode });
      },
    }, INSTANCE_MODES.map(([mode, key]) => el(doc, "option", { value: mode, selected: (uses[use] || "off") === mode, text: t(key) })));
    return el(doc, "tr", null,
      el(doc, "th", { scope: "row", text: t(labelKey) }),
      el(doc, "td", null, select),
      el(doc, "td", { text: chosenOf(use) }));
  });
  const usesTable = el(doc, "div", { className: "pb-table-wrap" }, el(doc, "table", { className: "pb-table", "data-instance-uses": "true" },
    el(doc, "thead", null, el(doc, "tr", null, [t("instUseColPurpose"), t("instUseColMode"), t("instUseColChosen")].map((h) => el(doc, "th", { text: h })))),
    el(doc, "tbody", null, usesRows)));

  // 2. Endpoint table with capability chips.
  const capChips = (endpoint) => {
    const caps = endpoint.capabilities;
    if (!caps) return el(doc, "span", { className: "pb-muted", text: t("instCapUnchecked") });
    const emb = caps.embeddings && typeof caps.embeddings === "object" ? caps.embeddings : null;
    const out = [];
    if (caps.chat) out.push(chip(t("instCapChat")));
    if (caps.systemone) out.push(chip(t("instCapSystemOne")));
    if (emb?.ok) out.push(chip(t("instCapEmbeddings", { dimensions: emb.dimensions ?? "?", verified: t(`instVerified_${emb.verified || "unverified"}`) })));
    if (caps.vision === "yes") out.push(chip(t("instCapVision"), t("instCapDetected")));
    if (caps.audio === "yes") out.push(chip(t("instCapAudio"), t("instCapDetected")));
    return out.length ? out : el(doc, "span", { className: "pb-muted", text: t("instCapNone") });
  };
  const endpointRows = endpoints.map((endpoint) => {
    const acked = endpoint.egress?.acknowledged === true;
    const shown = endpoint.state || "unknown";
    return el(doc, "tr", { "data-instance-endpoint": endpoint.id },
      el(doc, "td", { className: "pb-num", text: endpoint.priority ?? "—" }),
      el(doc, "th", { scope: "row" }, endpoint.label || endpoint.id, el(doc, "div", { className: "pb-muted pb-text-sm" }, el(doc, "code", { text: endpoint.id }))),
      el(doc, "td", { text: endpoint.host || "—" }),
      el(doc, "td", null, renderBadge(doc, INSTANCE_BADGE_STATE[shown] || "unknown", lang, t(`instState_${shown}`)),
        endpoint.blocked ? el(doc, "div", { className: "pb-muted pb-text-sm", text: endpoint.blocked }) : null),
      el(doc, "td", { className: "pb-num", text: Number.isFinite(endpoint.latencyMs) ? `${endpoint.latencyMs} ms` : "—" }),
      el(doc, "td", null, renderBadge(doc, acked ? "ok" : "blocked", lang, acked ? t("instAcked") : t("instNotAcked"))),
      el(doc, "td", null, el(doc, "div", { className: "pb-chip-row" }, capChips(endpoint))),
      el(doc, "td", null, el(doc, "div", { className: "pb-row" },
        button(t("instProbeBtn"), () => act(`probe-${endpoint.id}`, "instance.probe", { id: endpoint.id })),
        button(t("instProbeDeepBtn"), () => act(`probe-${endpoint.id}`, "instance.probe", { id: endpoint.id, deep: "yes" })),
        acked
          ? button(t("instRevokeBtn"), () => confirmAction({
              title: t("instConfirmRevokeTitle"), body: t("instConfirmRevokeBody", { host: endpoint.host || endpoint.id }), danger: false,
              onConfirm: () => act(`egress-${endpoint.id}`, "instance.egress.revoke", { id: endpoint.id }),
            }))
          : button(t("instAckBtn"), () => confirmAction({
              title: t("instConfirmAckTitle"), body: t("instConfirmAckBody", { host: endpoint.host || endpoint.id }), danger: false,
              onConfirm: () => act(`egress-${endpoint.id}`, "instance.egress.ack", { id: endpoint.id }),
            }), { primary: true }),
        button(t("instRemoveBtn"), () => confirmAction({
          title: t("instConfirmRemoveTitle"), body: t("instConfirmRemoveBody", { id: endpoint.id }), danger: true,
          onConfirm: () => act(`remove-${endpoint.id}`, "instance.remove", { id: endpoint.id }),
        }), { danger: true }))));
  });
  const endpointTable = endpoints.length
    ? el(doc, "div", { className: "pb-table-wrap" }, el(doc, "table", { className: "pb-table", "data-instance-endpoints": "true" },
        el(doc, "thead", null, el(doc, "tr", null, ["instColPriority", "instColEndpoint", "instColHost", "instColState", "instColLatency", "instColEgress", "instColCaps", "instColActions"].map((key) => el(doc, "th", { text: t(key) })))),
        el(doc, "tbody", null, endpointRows)))
    : el(doc, "div", { className: "pb-empty", text: t("instNoEndpoints") });

  // 3. Add form with the egress confirmation next to the host it binds to.
  const draft = state.instDraft || {};
  const patch = (change, silent = false) => setState({ instDraft: { ...(state.instDraft || {}), ...change } }, silent ? { silent: true } : {});
  const host = instanceHostOf(draft.baseUrl);
  const textField = (key, labelKey, extra = {}) => el(doc, "label", { className: "pb-setting-row" },
    el(doc, "span", { className: "pb-setting-label", text: t(labelKey) }),
    el(doc, "input", {
      type: extra.type || "text", className: "pb-input", value: draft[key] ?? "", placeholder: extra.placeholder || null, "aria-label": t(labelKey),
      disabled: !canAdminAll || busyAny, "data-instance-field": key, onInput: (event) => patch({ [key]: event.target.value }, true),
    }));
  const addPayload = instanceAddPayload(emptyState ? { ...draft, acknowledge: false } : draft);
  const addForm = canAdminAll ? el(doc, "article", { className: "pb-card", "data-instance-add": "true" },
    el(doc, "h3", { className: "pb-card-title", text: t("instAddTitle") }),
    textField("id", "instFieldId", { placeholder: "gpu1" }),
    textField("label", "instFieldLabel"),
    textField("baseUrl", "instFieldBaseUrl", { type: "url", placeholder: "https://gpu1.example.ts.net:8443" }),
    el(doc, "label", { className: "pb-setting-row" },
      el(doc, "span", { className: "pb-setting-label", text: t("instFieldBackend") }),
      el(doc, "select", {
        className: "pb-select", "aria-label": t("instFieldBackend"), disabled: busyAny, "data-instance-field": "backend",
        onChange: (event) => patch({ backend: event.target.value }),
      }, ["other", "llama-server", "litert-lm"].map((value) => el(doc, "option", { value, selected: (draft.backend || "other") === value, text: value })))),
    textField("priority", "instFieldPriority"),
    textField("model", "instFieldModel"),
    textField("apiKeyEnv", "instFieldKeyEnv", { placeholder: "GPU1_KEY" }),
    el(doc, "label", { className: "pb-setting-row" },
      el(doc, "span", { className: "pb-setting-label", text: t("instFieldProfile") }),
      el(doc, "select", {
        className: "pb-select", "aria-label": t("instFieldProfile"), disabled: busyAny, "data-instance-field": "embeddingProfile",
        onChange: (event) => patch({ embeddingProfile: event.target.value }),
      }, [el(doc, "option", { value: "", selected: !draft.embeddingProfile, text: t("instNoProfile") }),
        ...profiles.map((profile) => el(doc, "option", { value: profile.id, selected: draft.embeddingProfile === profile.id, text: `${profile.id} (${profile.dimensions ?? "?"}d)` }))])),
    draft.embeddingProfile ? textField("modelSha256", "instFieldSha") : null,
    textField("timeoutMs", "instFieldTimeout"),
    el(doc, "div", { className: "pb-muted pb-text-sm", text: t("instKeyHint") }),
    // Empty state: the confirmation is its own step after adding (button in the endpoint row), never ticked along.
    emptyState
      ? el(doc, "div", { className: "pb-muted pb-text-sm", "data-instance-ack-step": "true", text: t("instAckOwnStep") })
      : el(doc, "label", { className: "pb-checkbox-label", "data-instance-egress": "true" },
          el(doc, "input", { type: "checkbox", checked: draft.acknowledge === true, disabled: busyAny, onChange: (event) => patch({ acknowledge: event.target.checked }) }),
          host ? t("instAckLabel", { host }) : t("instAckNoHost")),
    draft.showErrors === true && !addPayload ? el(doc, "div", { className: "pb-banner is-warn", "data-instance-incomplete": "true", text: t("instAddIncomplete") }) : null,
    el(doc, "div", { className: "pb-row" },
      el(doc, "button", {
        type: "button", className: "pb-btn pb-btn-primary", disabled: busyAny, text: t("instAddBtn"),
        // The text fields update the draft without a re-render, so the payload is built from the draft at click time.
        onClick: async () => {
          const payload = instanceAddPayload(emptyState ? { ...(state.instDraft || {}), acknowledge: false } : state.instDraft);
          if (!payload) return setState({ instDraft: { ...(state.instDraft || {}), showErrors: true } });
          const res = await act("add", "instance.add", payload);
          if (res?.ok === true) setState({ instDraft: {} });
          return res;
        },
      })))
    : null;

  // 4. Local fallback. The media slots are shown only when configured.
  const models = Array.isArray(raw.models) ? raw.models : [];
  const slotRows = ["chat", "embedding", ...["media", "vision"].filter(slot => raw.slots?.[slot])].map((slot) => {
    const info = (raw.slots || {})[slot] || {};
    const files = info.files || { state: "missing" };
    const processState = info.process?.state || "idle";
    const model = slot === "chat" ? models.find((entry) => entry.id === info.model) : null;
    const downloading = files.state === "downloading" || files.state === "validating";
    const ready = files.state === "ready";
    const cells = [
      el(doc, "th", { scope: "row", text: slotLabel(slot) }),
      el(doc, "td", { text: (slot === "embedding" ? info.profile : info.model) || "—" }),
      el(doc, "td", null, renderBadge(doc, ready ? "ready" : files.state === "failed" ? "failed" : downloading ? "downloading" : files.state === "unsupported" ? "disabled" : "missing", lang, t(`instFiles_${files.state}`)),
        model?.size ? el(doc, "div", { className: "pb-muted pb-text-sm", text: formatBytes(model.size, lang) }) : null,
        downloading && Number(files.bytesTotal) > 0 ? renderProgress(doc, files.bytesCompleted, files.bytesTotal, "is-warn") : null,
        files.errorCode ? el(doc, "div", { className: "pb-muted pb-text-sm", text: formatDecisionError(files.errorCode, lang) }) : null),
      el(doc, "td", null, renderBadge(doc, processState === "running" ? "ready" : processState === "failed" ? "failed" : processState === "idle" || processState === "not-installed" ? "disabled" : "validating", lang, t(`instProc_${processState}`)),
        info.process?.errorCode ? el(doc, "div", { className: "pb-muted pb-text-sm", text: formatDecisionError(info.process.errorCode, lang) }) : null),
      el(doc, "td", { text: info.run ? t("instTargetRun") : t("instTargetStop") }),
    ];
    if (slot === "media" || slot === "vision") {
      return el(doc, "tr", { "data-instance-slot": slot }, cells, el(doc, "td", { text: "—" }));
    }
    const licenseKey = `instance:${slot}`;
    const needsLicense = model?.requiresLicense === true && !model.acceptedAt && !ready;
    const accepted = state.remLicenseAck?.has?.(licenseKey) === true;
    const actions = [];
    if (slot === "chat" && !ready && !downloading) {
      actions.push(button(files.state === "interrupted" ? t("instResumeBtn") : t("instInstallBtn"),
        () => act(`install-${slot}`, "instance.install", { slot, ...(info.model ? { model: info.model } : {}), ...(needsLicense ? { accept_license: true } : {}) }),
        { primary: true, disabled: needsLicense && !accepted }));
    }
    if (downloading) actions.push(button(t("instCancelBtn"), () => act(`cancel-${slot}`, "instance.cancel", { slot })));
    if (ready && !info.run) actions.push(button(t("instStartBtn"), () => act(`start-${slot}`, "instance.start", { slot }), { primary: true }));
    if (info.run || ["starting", "running", "restarting"].includes(processState)) actions.push(button(t("instStopBtn"), () => act(`stop-${slot}`, "instance.stop", { slot })));
    if (processState === "failed") actions.push(button(t("instRestartBtn"), () => act(`restart-${slot}`, "instance.restart", { slot })));
    if (files.state !== "missing" && !downloading) {
      actions.push(button(t("instUninstallBtn"), () => confirmAction({
        title: t("instConfirmUninstallTitle"), body: t("instConfirmUninstallBody", { model: (slot === "chat" ? info.model : info.profile) || slot }), danger: true,
        onConfirm: () => act(`uninstall-${slot}`, "instance.uninstall", { slot }),
      }), { danger: true }));
    }
    const extras = [];
    if (needsLicense) {
      extras.push(el(doc, "label", { className: "pb-checkbox-label", "data-instance-license": slot },
        el(doc, "input", {
          type: "checkbox", checked: accepted, disabled: !canAdminAll || busyAny,
          onChange: (event) => {
            const next = new Set(state.remLicenseAck || []);
            if (event.target.checked) next.add(licenseKey); else next.delete(licenseKey);
            setState({ remLicenseAck: next });
          },
        }), t("instLicenseLabel", { license: model.license || "—" })));
    }
    if (slot === "embedding" && !ready && !downloading) extras.push(el(doc, "div", { className: "pb-muted pb-text-sm", "data-instance-no-pin": "true", text: t("instNoEmbeddingPin") }));
    cells.push(el(doc, "td", null, el(doc, "div", { className: "pb-row" }, actions), extras));
    return el(doc, "tr", { "data-instance-slot": slot }, cells);
  });
  const slotTable = el(doc, "div", { className: "pb-table-wrap" }, el(doc, "table", { className: "pb-table", "data-instance-slots": "true" },
    el(doc, "thead", null, el(doc, "tr", null, ["instColSlot", "instColModel", "instColFiles", "instColProcess", "instColTarget", "instColActions"].map((key) => el(doc, "th", { text: t(key) })))),
    el(doc, "tbody", null, slotRows)));

  // 5. Queue.
  const queueLines = [...endpoints, ...(Array.isArray(inst.local) ? inst.local : [])].map((entry) => {
    const queue = entry.queue || {};
    const waiting = Object.values(queue.waiting || {}).reduce((sum, value) => sum + (Number(value) || 0), 0);
    return { id: entry.label || entry.id, inflight: Number(queue.inflight) || 0, waiting };
  }).filter((entry) => entry.inflight > 0 || entry.waiting > 0);

  if (emptyState) {
    const hasCatalog = Array.isArray(raw.models) && raw.models.length > 0;
    return root(
      el(doc, "div", { className: "pb-empty", "data-instance-empty": "true", text: t("instEmptyHint") }),
      addForm,
      hasCatalog ? el(doc, "h3", { className: "pb-card-title", text: t("instLocalTitle") }) : null,
      hasCatalog ? el(doc, "p", { className: "pb-panel-desc", text: t("instLocalDesc") }) : null,
      hasCatalog ? slotTable : null,
    );
  }
  return root(
    raw.valid === false ? el(doc, "div", { className: "pb-banner is-danger", text: t("instInvalid") }) : null,
    el(doc, "h3", { className: "pb-card-title", text: t("instUsesTitle") }), usesTable,
    el(doc, "h3", { className: "pb-card-title", text: t("instEndpointsTitle") }), endpointTable,
    addForm,
    el(doc, "h3", { className: "pb-card-title", text: t("instLocalTitle") }),
    el(doc, "p", { className: "pb-panel-desc", text: t("instLocalDesc") }),
    slotTable,
    queueLines.length
      ? el(doc, "div", { className: "pb-muted pb-text-sm", "data-instance-queue": "true" },
          `${t("instQueueTitle")}: `, queueLines.map((entry) => `${entry.id} ${t("instQueueLine", { inflight: entry.inflight, waiting: entry.waiting })}`).join("; "))
      : null,
    el(doc, "div", { className: "pb-muted pb-text-sm", text: t("instEmbeddingHint") }),
    canAdminAll ? null : el(doc, "div", { className: "pb-muted pb-text-sm", "data-instance-readonly": "true" }, richText(doc, t("instReadOnly"))),
  );
}

export const MEDIA_LIMIT_NAMES = Object.freeze(["maxFileBytes", "maxAudioSeconds", "maxImagePixels", "maxBlobBytes", "maxStoreBytes"]);
const MEDIA_LIMIT_MAX = 1_099_511_627_776;
const MEDIA_MODALITIES = Object.freeze(["image", "audio"]);
const MEDIA_CHAT_KINDS = Object.freeze(["direct", "group"]);
const MEDIA_CODE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
// Profile ids may carry dots (lib/local-inference/profiles.js PROFILE_ID_RE); the target list of the re-embedding group uses this wider form.
const MEDIA_PROFILE_ID_RE = /^[a-z][a-z0-9._-]{0,47}$/;
/** Ids of a migration run: they travel inside requests only and are never shown. */
const MEDIA_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Model names shown in placeholders: like a code, with dots and colons for tags, never a path or free text. */
const MEDIA_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(?:,(?:cpu|gpu|npu)(?:,[0-9]{1,9})?)?$/;

/**
 * Positive whole number from a text field (digits only), or null.
 * @param {unknown} value Field text.
 * @param {number} [max] Upper bound.
 * @returns {number|null}
 */
export function mediaPositiveInt(value, max = MEDIA_LIMIT_MAX) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,13}$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 0 && n <= max ? n : null;
}

/**
 * Operating limits the administrator typed into the card; empty fields are left out.
 * @param {object|undefined} draft Card draft (`lim_<name>` keys).
 * @returns {{limits: object, invalid: boolean}}
 */
export function mediaLimitsPayload(draft) {
  const limits = {};
  let invalid = false;
  for (const name of MEDIA_LIMIT_NAMES) {
    const raw = draft?.[`lim_${name}`];
    if (raw === undefined || String(raw).trim() === "") continue;
    const n = mediaPositiveInt(raw);
    if (n === null) invalid = true; else limits[name] = n;
  }
  return { limits, invalid };
}

/**
 * Absolute ffmpeg path from the field: undefined when empty, null when malformed (same rule as the server).
 * @param {unknown} value
 * @returns {string|undefined|null}
 */
export function mediaFfmpegPath(value) {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  return text.length <= 1024 && text.startsWith("/") && !text.includes("..") ? text : null;
}

/** Counter names and numbers only, summed over agents (shadow counters carry no content). */
function mediaCounterSums(source) {
  const sums = {};
  for (const counters of Object.values(source && typeof source === "object" ? source : {})) {
    for (const [name, value] of Object.entries(counters && typeof counters === "object" ? counters : {})) {
      if (!MEDIA_CODE_RE.test(name) || !Number.isFinite(value)) continue;
      sums[name] = (sums[name] || 0) + value;
    }
  }
  return sums;
}
/** Translation of a closed key, or the fallback when the catalog has none. */
const mediaKnown = (t, key, fallback) => {
  const text = t(key);
  return text !== key ? text : fallback;
};
/** Shadow counters with translated names for the known ones; unknown names (already code-shaped) stay as they are. */
const mediaCounterText = (sums, t) => Object.entries(sums).map(([name, n]) => `${mediaKnown(t, `mediaShadow_${name}`, name)} ${n}`).join(", ") || "0";

/**
 * One operating limit with its unit: bytes through formatBytes, seconds, megapixels.
 * @param {string} name Limit name.
 * @param {unknown} value Stored or typed value.
 * @param {Function} t Translator.
 * @param {string} lang Language code.
 * @returns {string}
 */
export function mediaLimitValue(name, value, t, lang = "en") {
  const n = Number(value);
  if (!(n > 0)) return t("mediaLimUnset");
  if (name === "maxAudioSeconds") return `${formatNumber(n, lang)} ${t("mediaUnitSeconds")}`;
  // Below 0.1 megapixel the rounded value would read "0": show the pixel count itself.
  if (name === "maxImagePixels") return n < 100_000 ? `${formatNumber(n, lang)} ${t("mediaUnitPixels")}` : `${formatNumber(Math.round(n / 100_000) / 10, lang)} ${t("mediaUnitMegapixel")}`;
  return formatBytes(Number.isSafeInteger(n) ? n : -1, lang);
}
/** Translated, comma-separated names of operating limits (unknown names are dropped). */
const mediaLimitNames = (names, t) => names.filter((name) => MEDIA_LIMIT_NAMES.includes(name)).map((name) => t(`mediaLimShort_${name}`)).join(", ");
const mediaLimitText = (name, value, t, lang) => `${t(`mediaLimShort_${name}`)} ${mediaLimitValue(name, value, t, lang)}`;

const MEDIA_REEMBED_STATES = Object.freeze(["migratable", "blob_missing", "too_large", "no_decoder", "blob_changed", "rejected", "modality_unsupported", "embed_failed"]);
const mediaCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
function mediaDuration(ms, t, lang) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} ${t("mediaUnitSeconds")}`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} ${t("mediaRe_minutes")}`;
  return `${formatNumber(Math.round(minutes / 6) / 10, lang)} ${t("mediaRe_hours")}`;
}

/**
 * Readable lines of a re-embedding report answer (rows per state, rows that stay behind, failure codes, estimate): numbers and codes only,
 * never ids, paths or texts. Any other answer gives no lines.
 * @param {object} res Answer of plur1bus.media.admin.
 * @param {Function} t Translator.
 * @param {string} [lang] Language code.
 * @returns {Array<[string, string]>} Label and value pairs.
 */
export function mediaResultDetails(res, t, lang = "en") {
  const out = [];
  if (!res || typeof res !== "object") return out;
  const report = MEDIA_REEMBED_REPORT_CODES.includes(res.code) && res.report && typeof res.report === "object" ? res.report : null;
  if (report) mediaReportLines(report, res, out, t, lang);
  // The way back before it happens: rows that are lost and rows that lose their newer version (numbers only).
  if (res.code === "reembed_switchback_preview") {
    const lost = res.lostRows && typeof res.lostRows === "object" ? res.lostRows : {};
    out.push([t("mediaRe_lost"), `${t("mediaModalityImage")} ${formatNumber(mediaCount(lost.image) ?? 0, lang)}, ${t("mediaModalityAudio")} ${formatNumber(mediaCount(lost.audio) ?? 0, lang)}`]);
    if (mediaCount(res.changedRows) !== null) out.push([t("mediaRe_changed"), formatNumber(res.changedRows, lang)]);
  }
  if (res.code === "reembed_discarded" || res.code === "reembed_discarded_previous" || res.code === "reembed_discarded_holder") {
    if (mediaCount(res.uniqueRows) !== null) out.push([t("mediaRe_unique"), formatNumber(res.uniqueRows, lang)]);
    if (mediaCount(res.strandedDeleted) !== null) out.push([t("mediaRe_deleted"), formatNumber(res.strandedDeleted, lang)]);
  }
  // Snapshots are only counted, never changed: number and age of the newest one.
  const snap = res.snapshots && typeof res.snapshots === "object" ? res.snapshots : null;
  if (snap && mediaCount(snap.count) !== null) {
    out.push([t("mediaRe_snapshots"), t("mediaRe_snapshotText", { count: formatNumber(snap.count, lang), age: mediaCount(snap.newestAgeMs) !== null ? mediaDuration(snap.newestAgeMs, t, lang) : "—" })]);
  }
  if (res.code === "reembed_cleanup" && res.candidates && typeof res.candidates === "object") {
    out.push([t("mediaRe_cleanup"), `${formatNumber(mediaCount(res.candidates.count) ?? 0, lang)}${mediaCount(res.candidates.bytes) ? ` (${formatBytes(res.candidates.bytes, lang)})` : ""}; ${t("mediaRe_deleted")} ${formatNumber(mediaCount(res.removed) ?? 0, lang)}`]);
  }
  return out;
}

const MEDIA_REEMBED_REPORT_CODES = Object.freeze(["reembed_report", "reembed_planned", "reembed_rollback_planned"]);
/** Rows, stay-behind, failures, estimate and ffmpeg lines of a report (shared by the report, the plan and the counter-migration plan). */
function mediaReportLines(report, res, out, t, lang) {
  const rows = report.rows && typeof report.rows === "object" ? report.rows : {};
  const total = mediaCount(rows.total);
  if (total !== null) {
    // "ready" is listed when the report carries it, so that the parts add up to the total.
    const parts = [`${t("mediaRe_total")} ${formatNumber(total, lang)}`];
    for (const state of ["ready", ...MEDIA_REEMBED_STATES]) if (mediaCount(rows[state])) parts.push(`${t(`mediaRe_state_${state}`)} ${formatNumber(rows[state], lang)}`);
    out.push([t("mediaRe_rows"), parts.join("; ")]);
  }
  const stay = report.stayBehind && typeof report.stayBehind === "object" ? report.stayBehind : null;
  if (stay) {
    const parts = MEDIA_REEMBED_STATES.filter((state) => mediaCount(stay[state]?.count)).map((state) => `${t(`mediaRe_state_${state}`)} ${formatNumber(stay[state].count, lang)}`);
    const sum = MEDIA_REEMBED_STATES.reduce((acc, state) => acc + (mediaCount(stay[state]?.count) ?? 0), 0);
    out.push([t("mediaRe_stayBehind"), parts.length ? `${formatNumber(sum, lang)} (${parts.join(", ")})` : t("mediaRe_none")]);
  }
  if (report.embedFailures && typeof report.embedFailures === "object") {
    const codes = {};
    for (const reason of Object.values(report.embedFailures)) if (typeof reason === "string" && MEDIA_CODE_RE.test(reason)) codes[reason] = (codes[reason] || 0) + 1;
    const list = Object.entries(codes).slice(0, 12).map(([code, n]) => `${code} ${n}`);
    if (list.length) out.push([t("mediaRe_failures"), list.join(", ")]);
  }
  const est = res.estimate && typeof res.estimate === "object" ? res.estimate : null;
  if (est) {
    const files = est.files && typeof est.files === "object" ? est.files : {};
    if (mediaCount(files.image) !== null || mediaCount(files.audio) !== null) {
      out.push([t("mediaRe_files"), `${t("mediaModalityImage")} ${formatNumber(mediaCount(files.image) ?? 0, lang)}, ${t("mediaModalityAudio")} ${formatNumber(mediaCount(files.audio) ?? 0, lang)}`]);
    }
    const span = est.estimatedMs && typeof est.estimatedMs === "object" ? est.estimatedMs : {};
    if (mediaCount(span.minMs) !== null && mediaCount(span.maxMs) !== null) out.push([t("mediaRe_time"), `${mediaDuration(span.minMs, t, lang)} – ${mediaDuration(span.maxMs, t, lang)}`]);
    if (mediaCount(est.egressBytes) !== null) out.push([t("mediaRe_egress"), formatBytes(est.egressBytes, lang)]);
    // Warnings come as codes; only a code with a stored translation is shown, free text never.
    const notes = (Array.isArray(est.warnings) ? est.warnings : []).filter((code) => typeof code === "string" && MEDIA_CODE_RE.test(code) && t(`mediaWarn_${code}`) !== `mediaWarn_${code}`).slice(0, 6);
    if (notes.length) out.push([t("mediaRe_warnings"), notes.map((code) => t(`mediaWarn_${code}`)).join(" ")]);
  }
  if (report.ffmpeg && typeof report.ffmpeg === "object") {
    out.push([t("mediaRe_ffmpeg"), `${report.ffmpeg.enabled ? t("mediaOn") : t("mediaOff")} (${report.ffmpeg.available ? t("mediaAvailable") : t("mediaMissing")})`]);
  }
}

/**
 * Numbers and codes of one admin answer for the result line: no paths, no texts.
 * @param {object} res Answer of plur1bus.media.admin or plur1bus.instance.admin.
 * @param {Function} [t] Translator; without it the raw codes are written (machine-readable form).
 * @returns {string}
 */
export function mediaResultSummary(res, t) {
  const out = [];
  if (Number.isFinite(res?.affected)) out.push(t ? `${t("mediaSumAffected")} ${res.affected}` : `n=${res.affected}`);
  if (Array.isArray(res?.missing)) out.push(t ? mediaLimitNames(res.missing, t) : res.missing.filter((name) => MEDIA_LIMIT_NAMES.includes(name)).join(", "));
  if (Array.isArray(res?.results)) {
    for (const r of res.results) {
      if (typeof r?.agentId === "string" && MEDIA_CODE_RE.test(r.agentId)) {
        const code = typeof r.code === "string" && MEDIA_CODE_RE.test(r.code) ? r.code : null;
        out.push(`${r.agentId}: ${code ? (t ? mediaKnown(t, `mediaCode_${code}`, code) : code) : (t ? t("mediaSumRows", { selected: r.selected ?? 0, deleted: r.deleted ?? 0 }) : `${r.selected ?? 0}/${r.deleted ?? 0}`)}`);
      }
    }
  }
  if (Array.isArray(res?.endpoints)) {
    for (const e of res.endpoints) {
      if (typeof e?.id === "string" && MEDIA_CODE_RE.test(e.id)) {
        const code = typeof e.code === "string" && MEDIA_CODE_RE.test(e.code) ? e.code : null;
        out.push(`${e.id}: ${code ? (t ? mediaKnown(t, `mediaCode_${code}`, code) : code) : (t ? t(e.ok ? "mediaSumOk" : "mediaSumFailed") : (e.ok ? "ok" : "failed"))}`);
      }
    }
  }
  if (res?.ffmpeg && typeof res.ffmpeg === "object") {
    if (t) out.push(t("mediaSumFfmpeg", { state: res.ffmpeg.available ? t("mediaAvailable") : t("mediaMissing") }));
    else out.push(`ffmpeg: ${res.ffmpeg.available ? "found" : "missing"}${typeof res.ffmpeg.state === "string" && MEDIA_CODE_RE.test(res.ffmpeg.state) ? `/${res.ffmpeg.state}` : ""}`);
  }
  if (res?.report && typeof res.report === "object") {
    // The re-embedding report's version number says nothing to the reader; its numbers come through mediaResultDetails.
    for (const [name, n] of Object.entries(res.report)) if (name !== "schemaVersion" && MEDIA_CODE_RE.test(name) && Number.isFinite(n)) out.push(`${name}=${n}`);
  }
  return out.filter(Boolean).join("; ");
}

/* --------------------------------------------------------------------------
 * Card "Media space" (7.27.0): state, counters and the administrator switches.
 * Data comes from plur1bus.media.status (state.media). Every change goes to plur1bus.media.admin or
 * plur1bus.instance.admin, both operator.admin on the server; hiding a button here is only a convenience.
 * Nothing is switched on by the card itself, nothing is probed when it opens, and it shows counters and codes only, never
 * transcripts, descriptions or media paths. Text fields live in `state.mediaDraft`.
 * -------------------------------------------------------------------------- */
export function renderMediaCard(doc, ctx) {
  const { state, setState, t, canAdminAll, busyKeys, runMedia, confirmAction } = ctx;
  const lang = ctx.lang || "en";
  const isAdmin = canAdminAll === true;
  const raw = state.media?.data || null;
  // Readers see state and counters of a configured space; the first enable stays an administrator task.
  if (!isAdmin && (!raw || raw.configured !== true || !raw.config)) return null;
  const head = el(doc, "div", { className: "pb-panel-head" },
    el(doc, "div", null,
      el(doc, "h2", { className: "pb-panel-title", text: t("mediaTitle") }),
      el(doc, "p", { className: "pb-panel-desc", text: t("mediaDesc") })));
  const root = (...children) => el(doc, "section", { className: "pb-panel", "data-media-card": "true" }, head, ...children);
  if (!raw) return root(el(doc, "div", { className: "pb-empty", text: state.media?.error ? t("mediaUnavailable") : t("mediaLoading") }));
  const busyAny = [...busyKeys].some((key) => String(key).startsWith("media:"));
  const admin = (key, request, options) => runMedia(`media:${key}`, "plur1bus.media.admin", request, options);
  const instanceAdmin = (key, request) => runMedia(`media:${key}`, "plur1bus.instance.admin", request);
  const button = (text, onClick, extra = {}) => el(doc, "button", {
    type: "button", className: `pb-btn pb-btn-sm${extra.primary ? " pb-btn-primary" : ""}${extra.danger ? " pb-btn-danger" : ""}`,
    disabled: busyAny || extra.disabled === true, "aria-busy": extra.key && busyKeys.has(`media:${extra.key}`) ? "true" : null,
    "aria-pressed": extra.pressed === undefined ? null : String(extra.pressed), "aria-label": extra.label || null,
    "data-media-action": extra.key || null, text, onClick,
  });
  if (raw.configured !== true || !raw.config) {
    return root(
      raw.restartRequired
        ? el(doc, "div", { className: "pb-banner is-warn", "data-media-restart": "true", text: t("mediaRestartRequired") })
        : el(doc, "div", { className: "pb-empty", "data-media-empty": "true", text: t("mediaNotConfigured") }),
      el(doc, "div", { className: "pb-row" },
        button(t("mediaEnableShadowBtn"), () => admin("enable", { operation: "enable", mode: "shadow" }), { primary: true, key: "enable" }),
        raw.restartRequired ? button(t("mediaDisableBtn"), () => admin("disable", { operation: "disable" }), { danger: true, key: "disable" }) : null),
    );
  }
  const cfg = raw.config;
  const counters = raw.worker?.counters || {};
  const draft = () => state.mediaDraft || {};
  const patch = (change, silent = true) => { if (typeof setState === "function") setState({ mediaDraft: { ...draft(), ...change } }, silent ? { silent: true } : {}); };
  // For a field whose button waits for text: redraw when it becomes filled or empty, or the button keeps its old state.
  const patchGate = (key, value) => patch({ [key]: value }, !String(draft()[key] ?? "").trim() === !value.trim());
  const invalid = (field) => patch({ error: field }, false);
  const shadowSums = mediaCounterSums(raw.shadow);
  const queued = Object.entries(raw.queued || {}).filter(([agent]) => MEDIA_CODE_RE.test(agent));
  const queuedTotal = queued.reduce((sum, [, n]) => sum + (Number(n) || 0), 0);
  const missing = Array.isArray(cfg.limits?.missing) ? cfg.limits.missing.filter((name) => MEDIA_LIMIT_NAMES.includes(name)) : [];
  const mode = cfg.capture?.mode ?? "off";
  const storedLimit = (name) => (Number(cfg.limits?.[name]) > 0 ? Number(cfg.limits[name]) : undefined);
  // Days with unit; null means unlimited (spec 12.2), a missing field stays a dash.
  const retentionText = (days) => (Number(days) > 0 ? `${formatNumber(Number(days), lang)} ${t("mediaUnitDays")}` : days === null ? t("mediaRetentionUnlimited") : "—");
  const nameList = (names, keyOf) => names.map((name) => t(keyOf(name))).join(", ") || t("mediaNone");
  const useMode = (value) => mediaKnown(t, { off: "instModeOff", auto: "instModeAuto", gpu: "instModeGpu", local: "instModeLocal" }[value] ?? "", "—");
  const slots = (raw.instance?.slots || []).filter((slot) => MEDIA_CODE_RE.test(String(slot?.slot)));
  // Re-embedding block of plur1bus.media.status (only for an enabled space): state, numbers and the capability flags `can`.
  const re = raw.reembed && typeof raw.reembed === "object" && !Array.isArray(raw.reembed) ? raw.reembed : null;
  const reLatest = re?.latest && typeof re.latest === "object" ? re.latest : null;
  const reState = typeof reLatest?.state === "string" && MEDIA_CODE_RE.test(reLatest.state) ? reLatest.state : null;
  const reId = typeof reLatest?.id === "string" && MEDIA_ID_RE.test(reLatest.id) ? reLatest.id : null;
  const reCan = reLatest?.can && typeof reLatest.can === "object" ? reLatest.can : {};
  const reStateText = reState ? mediaKnown(t, `mediaReState_${reState}`, reState) : t("mediaReState_none");
  const dd = (text, num = true) => el(doc, "dd", { className: num ? "pb-num" : null, text });
  const dl = el(doc, "dl", { className: "pb-dl", "data-media-state": "true" },
    el(doc, "dt", { text: t("mediaLblEnabled") }), dd(raw.enabled ? t("mediaOn") : t("mediaOff"), false),
    el(doc, "dt", { text: t("mediaLblCapture") }), dd(mediaKnown(t, `mediaCaptureMode_${mode}`, "—"), false),
    el(doc, "dt", { text: t("mediaLblModalities") }), dd(nameList(MEDIA_MODALITIES.filter((name) => cfg.modalities?.[name]), (name) => (name === "image" ? "mediaModalityImage" : "mediaModalityAudio")), false),
    el(doc, "dt", { text: t("mediaLblChatKinds") }), dd(nameList(MEDIA_CHAT_KINDS.filter((name) => cfg.capture?.chatKinds?.[name]), (name) => (name === "direct" ? "mediaChatDirect" : "mediaChatGroup")), false),
    el(doc, "dt", { text: t("mediaLblRecall") }), dd(mediaKnown(t, `mediaRecallMode_${cfg.recall?.mode ?? "off"}`, "—"), false),
    el(doc, "dt", { text: t("mediaLblDescribe") }), dd(`${cfg.describe?.enabled ? t("mediaOn") : t("mediaOff")}${Number(cfg.describe?.maxPerHour) > 0 ? ` (${formatNumber(Number(cfg.describe.maxPerHour), lang)} ${t("mediaUnitPerHour")})` : ""}`, false),
    el(doc, "dt", { text: t("mediaLblFfmpeg") }), dd(`${raw.ffmpeg?.enabled ? t("mediaOn") : t("mediaOff")} (${raw.ffmpeg?.available ? t("mediaAvailable") : t("mediaMissing")})`, false),
    el(doc, "dt", { text: t("mediaLblCounters") }), dd(`${counters.embedded ?? 0} / ${counters.rejected ?? 0} / ${counters.deferred ?? 0}`),
    el(doc, "dt", { text: t("mediaLblCountersMore") }), dd(`${counters.blobMissing ?? 0} / ${counters.failed ?? 0} / ${counters.dropped ?? 0}`),
    el(doc, "dt", { text: t("mediaLblShadow") }), dd(mediaCounterText(shadowSums, t), false),
    el(doc, "dt", { text: t("mediaLblQueue") }), dd(queued.length ? `${queuedTotal} (${queued.map(([agent, n]) => `${agent} ${Number(n) || 0}`).join(", ")})` : String(queuedTotal)),
    el(doc, "dt", { text: t("mediaLblLimits") }), dd(MEDIA_LIMIT_NAMES.map((name) => mediaLimitText(name, storedLimit(name), t, lang)).join("; "), false),
    el(doc, "dt", { text: t("mediaLblRetention") }), dd(t("mediaRetentionValue", { media: retentionText(cfg.storage?.retentionDays), archive: retentionText(cfg.storage?.archiveRetentionDays) }), false),
    el(doc, "dt", { text: t("mediaLblUses") }), dd(raw.instance ? `${t("instUseMediaEmbedding")}: ${useMode(raw.instance.uses?.mediaEmbedding ?? "off")}; ${t("instUseImageDescription")}: ${useMode(raw.instance.uses?.imageDescription ?? "off")}` : "—", false),
    el(doc, "dt", { text: t("mediaLblSlots") }), dd(slots.length ? slots.map((slot) => `${mediaKnown(t, `mediaSlot_${slot.slot}`, slot.slot)}: ${MEDIA_CODE_RE.test(String(slot.state)) ? statusLabel(slot.state, lang) : "—"}`).join(", ") : "—", false),
    ...(re ? [el(doc, "dt", { text: t("mediaReLblLine") }), dd(`${reStateText}${raw.restartRequired ? `; ${t("mediaReLblRestart")}` : ""}`, false)] : []));
  // Capture mode on needs the limits of the modalities that are switched on; the server (missingLimits) asks the same.
  const neededLimits = MEDIA_LIMIT_NAMES.filter((name) => (name === "maxAudioSeconds" ? cfg.modalities?.audio !== false : name === "maxImagePixels" ? cfg.modalities?.image !== false : true));
  const unmetLimits = () => {
    const typed = mediaLimitsPayload(draft()).limits;
    return neededLimits.filter((name) => (typed[name] ?? storedLimit(name)) === undefined);
  };
  const banners = [
    raw.restartRequired ? el(doc, "div", { className: "pb-banner is-warn", "data-media-restart": "true", text: re ? `${t("mediaRestartRequired")} ${t("mediaRestartQuiet")}` : t("mediaRestartRequired") }) : null,
    missing.length ? el(doc, "div", { className: "pb-muted pb-text-sm", text: t("mediaLimitsMissing", { list: mediaLimitNames(missing, t) }) }) : null,
    mode === "shadow" ? el(doc, "div", { className: "pb-muted pb-text-sm", text: t("mediaShadowHint") }) : null,
    state.mediaLast?.text ? el(doc, "div", { className: `pb-banner ${state.mediaLast.ok ? "is-ok" : "is-warn"}`, role: "status", "data-media-result": "true", text: state.mediaLast.text }) : null,
    Array.isArray(state.mediaLast?.details) && state.mediaLast.details.length
      ? el(doc, "dl", { className: "pb-dl", "data-media-result-details": "true" },
        ...state.mediaLast.details.flatMap(([label, value]) => [el(doc, "dt", { text: String(label) }), el(doc, "dd", { text: String(value) })]))
      : null,
    isAdmin && draft().error ? el(doc, "div", { className: "pb-banner is-warn", role: "alert", "data-media-invalid": draft().error, text: t(`mediaInvalid_${draft().error}`, { list: draft().error === "limitsMissing" ? mediaLimitNames(unmetLimits(), t) : "" }) }) : null,
  ];
  if (!isAdmin) return root(...banners, dl);

  const group = (id, titleKey, ...children) => el(doc, "article", { className: "pb-card", role: "group", "aria-label": t(titleKey), "data-media-group": id },
    el(doc, "h3", { className: "pb-card-title", text: t(titleKey) }), ...children);
  const row = (...children) => el(doc, "div", { className: "pb-row" }, ...children);
  const hint = (text, attrs = {}) => el(doc, "div", { className: "pb-muted pb-text-sm", ...attrs, text });
  const field = (key, labelKey, extra = {}) => el(doc, "label", { className: "pb-setting-row" },
    el(doc, "span", { className: "pb-setting-label", text: extra.label || t(labelKey) }),
    el(doc, "input", {
      type: extra.type || "text", className: "pb-input", value: draft()[key] ?? extra.fallback ?? "", "aria-label": `${extra.label || t(labelKey)}${extra.unit ? ` (${extra.unit})` : ""}`,
      placeholder: extra.placeholder || null, inputmode: extra.type === "number" ? "numeric" : null, "data-media-field": key,
      disabled: busyAny, onInput: (event) => (extra.gate ? patchGate(key, event.target.value) : patch({ [key]: event.target.value })),
    }),
    extra.unit ? el(doc, "span", { className: "pb-muted pb-text-sm", "data-media-unit": key, text: extra.unit }) : null);
  const ask = (title, body, onConfirm, danger = false) => confirmAction({ title, body, danger, onConfirm });

  // 1. Main switch, modalities and chat kinds (the block has no per-agent key: the server refuses `agent`).
  // The server's enable operation also sets the main switch: switching a part on stays closed while the space is off.
  // The state is in the text only (no aria-pressed), so screen readers do not read it twice.
  // The button names the action ("Switch off images"); the current state is in the table above. Switching off is the danger style.
  const toggle = (labelKey, on, key, enableRequest, disableRequest, confirmBody) => {
    const liveBody = mode === "on" ? t("mediaCaptureLiveBody") : "";
    const body = [confirmBody, liveBody].filter(Boolean).join("\n");
    return button(
      t(on ? "mediaActOff" : "mediaActOn", { name: t(`mediaActName_${key.slice(key.indexOf("-") + 1)}`) }),
      () => (on
        ? ask(t("mediaOffTitle", { name: t(labelKey) }), t("mediaOffBody"), () => admin(key, disableRequest), true)
        : (body ? ask(t("mediaOnTitle", { name: t(labelKey) }), body, () => admin(key, enableRequest)) : admin(key, enableRequest))),
      { key, danger: on, disabled: !on && !raw.enabled });
  };
  const switchGroup = group("switch", "mediaGroupSwitch",
    row(raw.enabled
      ? button(t("mediaDisableBtn"), () => ask(t("mediaDisableBtn"), t("mediaDisableBody"), () => admin("disable", { operation: "disable" }), true), { danger: true, key: "disable" })
      : button(t("mediaEnableShadowBtn"), () => admin("enable", { operation: "enable", mode: "shadow" }), { primary: true, key: "enable" })),
    row(...MEDIA_MODALITIES.map((name) => toggle(name === "image" ? "mediaModImage" : "mediaModAudio", cfg.modalities?.[name] === true, `modality-${name}`,
      { operation: "enable", modality: name }, { operation: "disable", modality: name }))),
    row(...MEDIA_CHAT_KINDS.map((name) => toggle(name === "direct" ? "mediaKindDirect" : "mediaKindGroup", cfg.capture?.chatKinds?.[name] === true, `chat-${name}`,
      { operation: "enable", chatKind: name }, { operation: "disable", chatKind: name }, name === "group" ? t("mediaGroupOnBody") : null))),
    raw.enabled ? null : hint(t("mediaNeedMainSwitch"), { "data-media-need-main": "true" }),
    hint(t("mediaNoAgentScope")));

  // 2. Capture mode on: operating limits are typed here, the dialog shows the shadow counters first.
  const limitFields = MEDIA_LIMIT_NAMES.map((name) => field(`lim_${name}`, `mediaLimit_${name}`, { type: "number", fallback: storedLimit(name) ? String(storedLimit(name)) : "" }));
  const typedLimits = () => {
    // Prefilled values are not part of the draft: only what the administrator typed is sent.
    const { limits, invalid: bad } = mediaLimitsPayload(draft());
    return { limits, bad };
  };
  const captureGroup = group("capture", "mediaGroupCapture",
    hint(t("mediaCaptureHint")),
    raw.enabled ? null : hint(t("mediaNeedMainSwitch"), { "data-media-need-main": "true" }),
    ...limitFields,
    row(
      button(t("mediaLimitsSaveBtn"), () => {
        const { limits, bad } = typedLimits();
        if (bad || !Object.keys(limits).length) return invalid("limits");
        patch({ error: null });
        return admin("limits", { operation: "enable", limits });
      }, { key: "limits", disabled: !raw.enabled }),
      button(t("mediaCaptureOnBtn"), () => {
        const { limits: typed, bad } = typedLimits();
        if (bad) return invalid("limits");
        // The dialog shows the effective limits (typed value, else the stored one); the request carries exactly the ones of the active modalities.
        const effective = {};
        for (const name of neededLimits) {
          const value = typed[name] ?? storedLimit(name);
          if (value !== undefined) effective[name] = value;
        }
        if (Object.keys(effective).length !== neededLimits.length) return invalid("limitsMissing");
        patch({ error: null });
        const listed = neededLimits.map((name) => mediaLimitText(name, effective[name], t, lang)).join("; ");
        return ask(t("mediaCaptureOnBtn"), t("mediaCaptureOnBody", { counters: mediaCounterText(shadowSums, t), limits: listed }),
          () => admin("capture-on", { operation: "enable", mode: "on", limits: effective, evaluatedShadow: true }), true);
      }, { danger: true, key: "capture-on", disabled: !raw.enabled || mode === "on" })));

  // 3. Image description: switch and rate (needed when switching on for the first time).
  // Like the switches above: the button names the action and carries no aria-pressed; the state is in the table.
  const describeOn = cfg.describe?.enabled === true;
  const rateOf = (fallback = "") => {
    const text = String(draft().maxPerHour ?? fallback).trim();
    return text === "" ? { ok: true, value: undefined } : { ok: mediaPositiveInt(text, 100_000) !== null, value: mediaPositiveInt(text, 100_000) };
  };
  const describeGroup = group("describe", "mediaGroupDescribe",
    field("maxPerHour", "mediaMaxPerHour", {
      type: "number", fallback: Number(cfg.describe?.maxPerHour) > 0 ? String(cfg.describe.maxPerHour) : "", unit: t("mediaUnitPerHour"),
      placeholder: Number(cfg.describe?.maxPerHour) > 0 ? t("mediaPlaceholderStored", { value: formatNumber(Number(cfg.describe.maxPerHour), lang) }) : t("mediaPlaceholderNone"),
    }),
    row(
      button(describeOn ? t("mediaDescribeOffBtn") : t("mediaDescribeOnBtn"), () => {
        if (describeOn) return admin("describe", { operation: "describe", on: false });
        const rate = rateOf();
        if (!rate.ok) return invalid("maxPerHour");
        patch({ error: null });
        return admin("describe", { operation: "describe", on: true, ...(rate.value ? { maxPerHour: rate.value } : {}) });
      }, { key: "describe" }),
      describeOn ? button(t("mediaRateSaveBtn"), () => {
        const rate = rateOf(String(Number(cfg.describe?.maxPerHour) > 0 ? cfg.describe.maxPerHour : ""));
        if (!rate.ok || !rate.value) return invalid("maxPerHour");
        patch({ error: null });
        return admin("describe-rate", { operation: "describe", on: true, maxPerHour: rate.value });
      }, { key: "describe-rate" }) : null),
    // The rate is only needed for the first switch-on; once one is stored the note would be noise.
    Number(cfg.describe?.maxPerHour) > 0 ? null : hint(t("mediaDescribeHint"), { "data-media-describe-hint": "true" }));

  // 4. ffmpeg.
  const ffmpegGroup = group("ffmpeg", "mediaGroupFfmpeg",
    field("ffmpegPath", "mediaFfmpegPath", { placeholder: "/usr/bin/ffmpeg", gate: true }),
    row(
      button(t("mediaFfmpegDetect"), () => admin("ffmpeg-detect", { operation: "ffmpeg", action: "detect" }), { key: "ffmpeg-detect" }),
      button(t("mediaFfmpegOn"), () => {
        const path = mediaFfmpegPath(draft().ffmpegPath);
        if (path === null) return invalid("path");
        patch({ error: null });
        return admin("ffmpeg-on", { operation: "ffmpeg", action: "on", ...(path ? { path } : {}) });
      }, { key: "ffmpeg-on", disabled: raw.ffmpeg?.enabled === true && !String(draft().ffmpegPath ?? "").trim() }),
      button(t("mediaFfmpegOff"), () => admin("ffmpeg-off", { operation: "ffmpeg", action: "off" }), { key: "ffmpeg-off", disabled: raw.ffmpeg?.enabled !== true })));

  // 5. Endpoints: egress per purpose, canary, model, removal. Each of them is its own click.
  const hostsOf = () => (raw.instance?.endpoints || []).map((endpoint) => String(endpoint.host || "")).filter(Boolean).join(", ") || "—";
  const endpointNodes = (raw.instance?.endpoints || []).map((endpoint) => {
    const id = endpoint.id;
    const parts = [["embedding", endpoint.media?.embedding, "mediaEmbedding"], ["description", endpoint.media?.description, "description"]].filter(([, part]) => part);
    const nodes = [row(el(doc, "span", { text: `${id} (${endpoint.host})` }))];
    for (const [label, part, kind] of parts) {
      const acknowledged = part.egress?.acknowledged === true;
      const kindLabel = t(label === "embedding" ? "mediaKindEmbedding" : "mediaKindDescription");
      const modalities = Array.isArray(part.modalities) ? part.modalities.filter((name) => MEDIA_MODALITIES.includes(name)) : [];
      const modalityNames = modalities.map((name) => t(name === "image" ? "mediaModalityImage" : "mediaModalityAudio")).join(", ");
      // Only a harmless model name is shown (no path, no spaces); anything else counts as unknown.
      const currentModel = typeof part.model === "string" && MEDIA_MODEL_RE.test(part.model) ? part.model : "";
      const model = String(draft()[`model:${id}:${kind}`] ?? "").trim();
      const modelKey = `model:${id}:${kind}`;
      const canaryText = kind === "mediaEmbedding"
        ? MEDIA_MODALITIES.filter((name) => modalities.includes(name)).map((name) => `${t(name === "image" ? "mediaModalityImage" : "mediaModalityAudio")}: ${part.capabilities?.[name]?.verified === "canary" ? t("mediaCanaryStored") : t("mediaCanaryNone")}`).join(", ")
        : "";
      nodes.push(row(
        el(doc, "span", { className: "pb-muted pb-text-sm", text: `${kindLabel}${modalities.length ? ` (${modalityNames})` : ""}${canaryText ? `; ${t("mediaCanary")}: ${canaryText}` : ""}` }),
        button(`${t(acknowledged ? "mediaRevokeBtn" : "mediaAckBtn")} (${kindLabel})`, () => ask(
          t(acknowledged ? "mediaRevokeTitle" : "mediaEgressTitle", { host: endpoint.host, kind: kindLabel }),
          acknowledged ? t(kind === "description" ? "mediaRevokeBodyDescription" : "mediaRevokeBodyEmbedding") : `${t(kind === "description" ? "mediaEgressDescription" : "mediaEgressEmbedding", { host: endpoint.host })}${kind === "mediaEmbedding" ? `\n${t("mediaEgressModalities", { list: modalityNames || "—" })}` : ""}${endpoint.backend === "litert-lm" ? `\n${t("mediaEgressLitert")}` : ""}`,
          () => instanceAdmin(`egress-${id}-${kind}`, { operation: acknowledged ? "revoke-media-egress" : "acknowledge-media-egress", id, kind }), acknowledged),
        { danger: acknowledged, key: `egress-${id}-${kind}`, label: `${t(acknowledged ? "mediaRevokeBtn" : "mediaAckBtn")} (${kindLabel}) ${id}` }),
        ...(kind === "mediaEmbedding" ? modalities.map((name) => button(`${t("mediaCanaryStoreBtn")} (${t(name === "image" ? "mediaModalityImage" : "mediaModalityAudio")})`, () => ask(
          t("mediaCanaryStoreBtn"), t("mediaCanaryBody", { host: endpoint.host, modality: t(name === "image" ? "mediaModalityImage" : "mediaModalityAudio") }),
          () => instanceAdmin(`canary-${id}-${name}`, { operation: "store-media-canary", id, modality: name })),
        { key: `canary-${id}-${name}`, label: `${t("mediaCanaryStoreBtn")} (${t(name === "image" ? "mediaModalityImage" : "mediaModalityAudio")}) ${id}`, disabled: !acknowledged || !part.profile })) : [])));
      const modelLabel = t("mediaModelFieldLabel", { kind: kindLabel, id });
      nodes.push(el(doc, "label", { className: "pb-setting-row" },
        el(doc, "span", { className: "pb-setting-label", text: modelLabel }),
        el(doc, "input", {
          type: "text", className: "pb-input", value: draft()[modelKey] ?? "", "aria-label": modelLabel,
          placeholder: currentModel ? t("mediaModelPlaceholderCurrent", { model: currentModel }) : t("mediaModelPlaceholderDefault"),
          "data-media-field": modelKey, disabled: busyAny, onInput: (event) => patchGate(modelKey, event.target.value),
        })));
      nodes.push(row(
        button(t("mediaModelSaveBtn"), () => {
          const typed = String(state.mediaDraft?.[modelKey] ?? "").trim();
          if (!typed || typed.length > 200) return invalid("model");
          patch({ error: null });
          const value = kind === "mediaEmbedding"
            ? { profile: part.profile, model: typed, ...(modalities.length ? { modalities } : {}), ...(part.enabled === false ? { enabled: false } : {}) }
            : { model: typed, ...(part.enabled === false ? { enabled: false } : {}) };
          const vars = { host: endpoint.host, id, kind: kindLabel, model: typed };
          const body = [t("mediaModelChangeBody", vars), kind === "mediaEmbedding" && typed !== currentModel ? t("mediaModelChangeVectors") : ""].filter(Boolean).join("\n");
          return ask(t("mediaModelChangeTitle", vars), body,
            () => instanceAdmin(`model-${id}-${kind}`, { operation: "set-endpoint-media", id, kind, value }), true);
        }, { key: `model-${id}-${kind}`, label: `${t("mediaModelSaveBtn")} ${id} (${kindLabel})`, disabled: !model || (kind === "mediaEmbedding" && !part.profile) }),
        button(t("mediaBlockRemoveBtn"), () => ask(t("mediaBlockRemoveTitle", { id, kind: kindLabel }), `${t("mediaBlockRemoveBody", { host: endpoint.host, id, kind: kindLabel })}\n${t(kind === "description" ? "mediaBlockRemoveFollowDescription" : "mediaBlockRemoveFollowEmbedding")}`,
          () => instanceAdmin(`remove-${id}-${kind}`, { operation: "set-endpoint-media", id, kind, value: null }), true), { danger: true, key: `remove-${id}-${kind}`, label: `${t("mediaBlockRemoveBtn")} ${id} (${kindLabel})` })));
    }
    return el(doc, "div", { className: "pb-stack", "data-media-endpoint": id }, ...nodes);
  });
  const endpointGroup = group("endpoints", "mediaGroupEndpoints",
    hint(t("mediaEndpointsHint")),
    ...endpointNodes,
    row(button(t("mediaDetectBtn"), () => ask(t("mediaDetectBtn"), t("mediaDetectBody", { hosts: hostsOf() }), () => admin("detect", { operation: "detect" })), { key: "detect" })));

  // 6. Queue and retention.
  const queueGroup = group("queue", "mediaGroupQueue",
    row(
      button(t("mediaRetryBtn"), () => admin("retry", { operation: "queue", action: "retry" }), { key: "retry" }),
      button(t("mediaQueueClearBtn"), () => ask(t("mediaQueueClearBtn"), t("mediaQueueClearBody", { n: queuedTotal }), () => admin("queue-clear", { operation: "queue", action: "clear" }), true), { danger: true, key: "queue-clear", disabled: queuedTotal === 0 })),
    field("purgeDays", "mediaPurgeDays", { type: "number", placeholder: String(cfg.storage?.retentionDays ?? "") }),
    row(
      button(t("mediaPurgeBtn"), () => {
        const text = String(state.mediaDraft?.purgeDays ?? "").trim();
        const days = text === "" ? undefined : mediaPositiveInt(text, 36_500);
        if (days === null) return invalid("days");
        patch({ error: null });
        return ask(t("mediaPurgeBtn"), t((days ?? Number(cfg.storage?.retentionDays) > 0) ? "mediaPurgeBody" : "mediaPurgeBodyNoAge", { days: days ?? cfg.storage?.retentionDays, archive: retentionText(cfg.storage?.archiveRetentionDays) === "—" ? t("mediaArchiveUnknown") : retentionText(cfg.storage?.archiveRetentionDays) }),
          () => admin("purge", { operation: "purge", ...(days ? { olderThanDays: days } : {}) }), true);
      }, { danger: true, key: "purge" }),
      re ? null : button(t("mediaReembedBtn"), () => ask(t("mediaReembedBtn"), t("mediaReembedBody"), () => admin("reembed", { operation: "reembed" })), { key: "reembed" })),
    hint(t("mediaCliHint")));

  // 7. Media re-embedding (package B1-13b): which buttons show follows `reembed.latest.can` of the status, never a state of the card.
  // Dangerous steps sit behind a dialog. A confirmation token is fetched and used inside `runMedia` (`tokenFor`); it never reaches state or DOM.
  // The card shows numbers and codes only: no run id, no row id, no path.
  const reembedGroup = re ? (() => {
    const progress = reLatest?.progress && typeof reLatest.progress === "object" ? reLatest.progress : null;
    const planRows = reLatest?.plan?.rows && typeof reLatest.plan.rows === "object" ? reLatest.plan.rows : null;
    const validation = reLatest?.validation && typeof reLatest.validation === "object" ? reLatest.validation : null;
    const catchUp = reLatest?.switchCatchUp && typeof reLatest.switchCatchUp === "object" ? reLatest.switchCatchUp : null;
    const register = re.register && typeof re.register === "object" ? re.register : {};
    const queue = re.queue && typeof re.queue === "object" ? re.queue : null;
    const profile = re.profile && typeof re.profile === "object" ? re.profile : null;
    const num = (value) => formatNumber(mediaCount(value) ?? 0, lang);
    const stayStates = MEDIA_REEMBED_STATES.filter((name) => name !== "migratable");
    const stateParts = (counts) => stayStates.filter((name) => mediaCount(counts?.[name])).map((name) => `${t(`mediaRe_state_${name}`)} ${num(counts[name])}`);
    const staySum = (counts) => stayStates.reduce((sum, name) => sum + (mediaCount(counts?.[name]) ?? 0), 0);
    const flag = (name) => draft()[`re_${name}`] === true;
    const targets = (Array.isArray(re.targets) ? re.targets : []).filter((id) => typeof id === "string" && MEDIA_PROFILE_ID_RE.test(id));
    const chosen = targets.includes(draft().re_target) ? draft().re_target : targets[0];
    const reset = () => patch({ re_ackLost: false, re_deleteStranded: false, re_deleteStrandedHolder: false, re_confirmUnique: false, re_listSnapshots: false }, false);
    const check = (name, labelKey) => el(doc, "label", { className: "pb-checkbox-label" },
      el(doc, "input", { type: "checkbox", checked: flag(name), disabled: busyAny, "data-media-field": `re_${name}`, onChange: (event) => patch({ [`re_${name}`]: event.target.checked === true }, false) }),
      t(labelKey));
    const rows = [];
    const add = (labelKey, value, attr) => { if (value) rows.push(el(doc, "dt", { text: t(labelKey) }), el(doc, "dd", { text: value, "data-media-re": attr })); };
    add("mediaReLblState", reStateText, "state");
    if (reLatest?.error && typeof reLatest.error.code === "string" && MEDIA_CODE_RE.test(reLatest.error.code)) add("mediaReLblError", mediaKnown(t, `mediaCode_${reLatest.error.code}`, reLatest.error.code), "error");
    if (progress) {
      const bits = [`${num(progress.percent)} %`];
      if (mediaCount(progress.rowsTotal)) bits.push(t("mediaReRowsOf", { done: num(progress.rowsDone), total: num(progress.rowsTotal) }));
      if (mediaCount(progress.pass)) bits.push(t("mediaRePass", { pass: num(progress.pass) }));
      if (mediaCount(progress.etaMs) && progress.active) bits.push(t("mediaReEta", { time: mediaDuration(progress.etaMs, t, lang) }));
      if (progress.paused === true) bits.push(t("mediaRePaused"));
      if (progress.active === true) bits.push(t("mediaReActive"));
      add("mediaReLblProgress", bits.join("; "), "progress");
    }
    if (planRows) {
      const parts = [`${t("mediaRe_total")} ${num(planRows.total)}`];
      for (const name of MEDIA_REEMBED_STATES) if (mediaCount(planRows[name])) parts.push(`${t(`mediaRe_state_${name}`)} ${num(planRows[name])}`);
      add("mediaReLblRows", parts.join("; "), "rows");
    }
    if (validation) add("mediaReLblValidation", t("mediaReValidationText", { probed: num(validation.probed), rows: num(validation.rows), ms: num(validation.freezeMs), delta: num(validation.finalDeltaRows) }), "validation");
    if (catchUp) add("mediaReLblCatchUp", t("mediaReCatchUpText", { rows: num(catchUp.rows), ms: num(catchUp.ms) }), "catchup");
    if (mediaCount(reLatest?.embedFailed?.count)) add("mediaReLblFailed", num(reLatest.embedFailed.count), "failed");
    if (queue) add("mediaReLblQueue", t("mediaReQueueText", { waiting: num(queue.waiting), cap: num(queue.cap), full: num(queue.full) }), "queue");
    const retained = (Array.isArray(register.retained) ? register.retained : []).filter((entry) => entry && typeof entry.role === "string" && MEDIA_CODE_RE.test(entry.role));
    add("mediaReLblRegister", [...(register.sealed === true ? [t("mediaReSealed")] : []), ...(retained.length
      ? retained.map((entry) => t("mediaReRetained", { role: mediaKnown(t, `mediaReRole_${entry.role}`, entry.role), rows: num(entry.strandedRows), flags: `${entry.discardPending ? `, ${t("mediaReFlagPending")}` : ""}${entry.discarding ? `, ${t("mediaReFlagDiscarding")}` : ""}` }))
      : [t("mediaReNoRetained")])].join("; "), "register");
    if (profile) {
      // Ids come from the configuration and are shown only when code-shaped (no path, no text).
      const profileName = (value) => (typeof value === "string" && MEDIA_PROFILE_ID_RE.test(value) ? value : null);
      const activeProfile = profileName(profile.activeId);
      const configuredProfile = profileName(profile.configuredId);
      const bits = [];
      if (activeProfile || configuredProfile) bits.push(t("mediaReProfileIds", { active: activeProfile ?? "—", configured: configuredProfile ?? "—" }));
      if (profile.activeMissing === true) bits.push(t("mediaReProfileMissing"));
      else if (profile.mismatch === true) bits.push(t("mediaReProfileMismatch"));
      if (bits.length) add("mediaReLblProfile", bits.join("; "), "profile");
    }
    const history = (Array.isArray(re.history) ? re.history : []).map((entry) => entry?.state).filter((value) => typeof value === "string" && MEDIA_CODE_RE.test(value));
    if (history.length > 1) add("mediaReLblHistory", history.slice(0, -1).map((name) => mediaKnown(t, `mediaReState_${name}`, name)).join(", "), "history");

    const ownId = reId ? { id: reId } : {};
    const planCounts = planRows ?? {};
    // Always: report (reads), status (reads), clean-up check (dry run) and clean-up.
    // Age of a cancelled or failed target before a clean-up takes it (whole days, 0 to 3650); empty keeps the server default.
    // Read at click time: typing patches the draft without a redraw.
    const grace = () => {
      const text = String(draft().re_graceDays ?? "").trim();
      if (text === "") return { ok: true };
      return /^\d{1,4}$/.test(text) && Number(text) <= 3650 ? { ok: true, value: Number(text) } : { ok: false };
    };
    const cleanupRequest = (days, extra = {}) => ({ operation: "reembed", action: "cleanup", ...(days.value !== undefined ? { graceDays: days.value } : {}), ...extra });
    const graceNode = field("re_graceDays", "mediaReGraceDays", { type: "number" });
    const infoRow = row(
      button(t("mediaReembedBtn"), () => ask(t("mediaReembedBtn"), t("mediaReembedBody"), () => admin("reembed", { operation: "reembed" })), { key: "reembed" }),
      button(t("mediaReBtnStatus"), () => admin("reembed-status", { operation: "reembed", action: "status", ...ownId }), { key: "reembed-status" }),
      button(t("mediaReBtnCleanup"), () => { const days = grace(); return days.ok ? admin("reembed-cleanup", cleanupRequest(days)) : invalid("graceDays"); }, { key: "reembed-cleanup" }),
      button(t("mediaReBtnCleanupApply"), () => { const days = grace(); return days.ok ? ask(t("mediaReCleanupTitle"), t("mediaReCleanupBody"), () => admin("reembed-cleanup-apply", cleanupRequest(days, { apply: true })), true) : invalid("graceDays"); }, { danger: true, key: "reembed-cleanup-apply" }));

    // Plan: the target is chosen from the profiles the status lists (code-shaped ids only).
    const planNode = reCan.plan === true ? el(doc, "div", { className: "pb-stack", "data-media-re-plan": "true" },
      el(doc, "label", { className: "pb-setting-row" },
        el(doc, "span", { className: "pb-setting-label", text: t("mediaReTargetLabel") }),
        el(doc, "select", {
          className: "pb-select", "aria-label": t("mediaReTargetLabel"), disabled: busyAny || !targets.length, "data-media-field": "re_target",
          onChange: (event) => patch({ re_target: event.target.value }),
        }, targets.map((id) => el(doc, "option", { value: id, selected: id === chosen, text: id })))),
      targets.length ? null : hint(t("mediaReNoTarget")),
      row(button(t("mediaReBtnPlan"), () => {
        const pick = targets.includes(draft().re_target) ? draft().re_target : targets[0];
        if (!pick) return null;
        return ask(t("mediaRePlanTitle"), t("mediaRePlanBody", { profile: pick }), () => admin("reembed-plan", { operation: "reembed", action: "plan", profile: pick }));
      }, { primary: true, key: "reembed-plan", disabled: !targets.length }))) : null;

    // The run: start or resume (token of the plan, fetched inside runMedia), pause, catch up, cancel, switch.
    const runButtons = [];
    const runPlan = reLatest?.plan && typeof reLatest.plan === "object" ? reLatest.plan : {};
    const runTarget = typeof runPlan.profile === "string" && MEDIA_PROFILE_ID_RE.test(runPlan.profile) ? runPlan.profile : "—";
    const runBytes = mediaCount(runPlan.egressBytes) !== null ? formatBytes(runPlan.egressBytes, lang) : "—";
    if (reCan.run === true && reId) runButtons.push(button(reState === "running" || reState === "validating" ? t("mediaReBtnResume") : t("mediaReBtnStart"),
      () => ask(t("mediaReRunTitle"), t("mediaReRunBody", { target: runTarget, bytes: runBytes }), () => admin("reembed-run", { operation: "reembed", action: "run", id: reId }, { tokenFor: "run" })), { primary: true, key: "reembed-run" }));
    if (reCan.pause === true && reId) runButtons.push(button(t("mediaReBtnPause"), () => admin("reembed-pause", { operation: "reembed", action: "pause", id: reId }), { key: "reembed-pause" }));
    if (reCan.catchup === true && reId) runButtons.push(button(t("mediaReBtnCatchup"),
      () => ask(t("mediaReCatchupTitle"), t("mediaReCatchupBody"), () => admin("reembed-catchup", { operation: "reembed", action: "catchup", id: reId }, { tokenFor: "run" })), { key: "reembed-catchup" }));
    if (reCan.cancel === true && reId) runButtons.push(button(t("mediaReBtnCancel"),
      () => ask(t("mediaReCancelTitle"), t("mediaReCancelBody"), () => admin("reembed-cancel", { operation: "reembed", action: "cancel", id: reId }), true), { danger: true, key: "reembed-cancel" }));
    if (reCan.switch === true && reId) runButtons.push(button(t("mediaReBtnSwitch"), () => ask(t("mediaReSwitchTitle"),
      [t("mediaReSwitchBody", { moving: num(planCounts.migratable), staying: num(staySum(planCounts)), list: stateParts(planCounts).join(", ") || t("mediaRe_none"), delta: num(validation?.finalDeltaRows) }), validation && mediaCount(validation.probed) === 0 ? t("mediaReNoProbe") : ""].filter(Boolean).join("\n"),
      () => admin("reembed-switch", { operation: "reembed", action: "switch", id: reId }, { tokenFor: "run" })), { primary: true, danger: false, key: "reembed-switch" }));

    // After the switch: the way back with loss (preview first, confirmed with a tick), the counter-migration without loss, discarding.
    const afterNodes = [];
    if (reCan.switchback === true && reId) {
      afterNodes.push(check("ackLost", "mediaReChkLost"));
      afterNodes.push(row(button(t("mediaReBtnSwitchback"), async () => {
        // The preview only reads: its numbers go into the dialog, not into a "done" toast.
        const preview = await admin("reembed-switchback", { operation: "reembed", action: "switchbackPreview", id: reId }, { quiet: true });
        if (preview?.code !== "reembed_switchback_preview") return preview;
        const lost = (mediaCount(preview.lostRows?.image) ?? 0) + (mediaCount(preview.lostRows?.audio) ?? 0);
        return ask(t("mediaReSwitchbackTitle"), t("mediaReSwitchbackBody", { lost: formatNumber(lost, lang), changed: num(preview.changedRows) }),
          async () => { const res = await admin("reembed-switchback-do", { operation: "reembed", action: "switchback", id: reId, acknowledgeLostWrites: true }); reset(); return res; }, true);
      }, { danger: true, key: "reembed-switchback", disabled: !flag("ackLost") })));
    }
    if (reCan.rollback === true && reId) afterNodes.push(row(button(t("mediaReBtnRollback"),
      () => ask(t("mediaReRollbackTitle"), t("mediaReRollbackBody"), () => admin("reembed-rollback", { operation: "reembed", action: "rollback", id: reId })), { key: "reembed-rollback" })));
    if (reCan.discardTarget === true && reId) afterNodes.push(row(button(t("mediaReBtnDiscardTarget"),
      () => ask(t("mediaReDiscardTargetTitle"), t("mediaReDiscardTargetBody", { bytes: mediaCount(reLatest?.discardPreview?.bytes) !== null ? formatBytes(reLatest.discardPreview.bytes, lang) : "—" }), () => admin("reembed-discard-target", { operation: "reembed", action: "discard", id: reId, scope: "target" }), true), { danger: true, key: "reembed-discard-target" })));
    if (reCan.discardRolledBack === true && reId) {
      afterNodes.push(check("confirmUnique", "mediaReChkUnique"), check("listSnapshots", "mediaReChkSnapshots"));
      afterNodes.push(row(button(t("mediaReBtnDiscardRolledBack"), () => ask(t("mediaReDiscardRolledTitle"), t("mediaReDiscardRolledBody", { n: num(reLatest?.discardPreview?.uniqueRows) }), async () => {
        const res = await admin("reembed-discard-rolledback", { operation: "reembed", action: "discard", id: reId, scope: "rolledBack", ...(flag("confirmUnique") ? { confirmUniqueRows: true } : {}), ...(flag("listSnapshots") ? { listSnapshots: true } : {}) }, { tokenFor: "discard-previous" });
        if (res?.ok === true) reset();
        return res;
      }, true), { danger: true, key: "reembed-discard-rolledback" })));
    }
    if (reCan.discardPrevious === true && reId) {
      const stranded = reLatest?.discardPreview?.stranded && typeof reLatest.discardPreview.stranded === "object" ? reLatest.discardPreview.stranded : {};
      // B1-13-3: rows that stayed behind go only with the tick, so the button waits for it and the dialog says they are deleted.
      const strandedSum = staySum(stranded);
      const needsTick = strandedSum > 0 && !flag("deleteStranded");
      const prevBody = t("mediaReDiscardPrevBody", { staying: num(strandedSum), list: stateParts(stranded).join(", ") || t("mediaRe_none") });
      afterNodes.push(hint([prevBody, needsTick ? t("mediaReDiscardPrevNeedsTick") : ""].filter(Boolean).join(" "), { "data-media-re-stranded": "true" }));
      afterNodes.push(check("deleteStranded", "mediaReChkStranded"), check("listSnapshots", "mediaReChkSnapshots"));
      afterNodes.push(row(button(t("mediaReBtnDiscardPrevious"), () => ask(t("mediaReDiscardPrevTitle"), [prevBody, strandedSum > 0 && flag("deleteStranded") ? t("mediaReDiscardPrevDeletes", { staying: num(strandedSum) }) : ""].filter(Boolean).join("\n"), async () => {
        const res = await admin("reembed-discard-previous", { operation: "reembed", action: "discard", id: reId, scope: "previous", ...(flag("deleteStranded") ? { deleteStranded: true } : {}), ...(flag("listSnapshots") ? { listSnapshots: true } : {}) }, { tokenFor: "discard-previous" });
        if (res?.ok === true) reset();
        return res;
      }, true), { danger: true, key: "reembed-discard-previous", disabled: needsTick })));
    }
    if (reCan.discardHolder === true && reId) {
      // The older generations a counter-migration leaves behind: the same rules as for the old generation (tick, token, dialog).
      const holder = reLatest?.discardPreview?.holder && typeof reLatest.discardPreview.holder === "object" ? reLatest.discardPreview.holder : {};
      const holderStranded = holder.stranded && typeof holder.stranded === "object" ? holder.stranded : {};
      const holderSum = staySum(holderStranded);
      const holderNeedsTick = holderSum > 0 && !flag("deleteStrandedHolder");
      const holderBody = t("mediaReDiscardHolderBody", { n: num(holder.count), staying: num(holderSum), list: stateParts(holderStranded).join(", ") || t("mediaRe_none") });
      afterNodes.push(hint([holderBody, holderNeedsTick ? t("mediaReDiscardPrevNeedsTick") : ""].filter(Boolean).join(" "), { "data-media-re-holder": "true" }));
      afterNodes.push(check("deleteStrandedHolder", "mediaReChkStranded"), check("listSnapshots", "mediaReChkSnapshots"));
      afterNodes.push(row(button(t("mediaReBtnDiscardHolder"), () => ask(t("mediaReDiscardHolderTitle"), [holderBody, holderSum > 0 && flag("deleteStrandedHolder") ? t("mediaReDiscardPrevDeletes", { staying: num(holderSum) }) : ""].filter(Boolean).join("\n"), async () => {
        const res = await admin("reembed-discard-holder", { operation: "reembed", action: "discard", id: reId, scope: "holder", ...(flag("deleteStrandedHolder") ? { deleteStranded: true } : {}), ...(flag("listSnapshots") ? { listSnapshots: true } : {}) }, { tokenFor: "discard-previous" });
        if (res?.ok === true) reset();
        return res;
      }, true), { danger: true, key: "reembed-discard-holder", disabled: holderNeedsTick })));
    }
    return group("reembed", "mediaGroupReembed",
      hint(t("mediaReHint")),
      rows.length ? el(doc, "dl", { className: "pb-dl", "data-media-reembed": "true" }, ...rows) : null,
      infoRow,
      graceNode,
      planNode,
      runButtons.length ? row(...runButtons) : null,
      ...afterNodes);
  })() : null;
  return root(...banners, dl, switchGroup, captureGroup, describeGroup, ffmpegGroup, endpointGroup, queueGroup, reembedGroup);
}

export function renderEmbeddingsView(doc, ctx) {
  const { status, controlUi, state, setState, t, lang, pendingSet, canWriteAll, canAdminAll, busyKeys, runAction, confirmAction } = ctx;
  const dimProfiles = Array.isArray(status.embeddingDimensionProfiles) ? status.embeddingDimensionProfiles : [];
  const prep = status.modelPreparation || null;
  const workflow = status.reembeddingWorkflow || {};
  const migration = workflow.migration || null;
  const steps = Array.isArray(workflow.steps) ? workflow.steps : [];

  const catalog = Array.isArray(controlUi?.embeddingProfiles) && controlUi.embeddingProfiles.length
    ? controlUi.embeddingProfiles
    : FALLBACK_EMBEDDING_PROFILES;

  // Group 18 pinned profiles by display family label
  const families = new Map();
  for (const item of catalog) {
    const id = item.profile || item.id;
    const fam = item.familyLabel || item.family || "Local Embedding";
    if (!families.has(fam)) families.set(fam, []);
    families.get(fam).push({ ...item, profile: id });
  }

  // 1. Dimension comparison table (no dead selects!)
  const spacePanel = el(doc, "section", { className: "pb-panel" },
    el(doc, "h2", { className: "pb-panel-title", text: t("embSpaceTitle") }),
    dimProfiles.length
      ? el(doc, "div", { className: "pb-table-wrap" },
          el(doc, "table", { className: "pb-table" },
            el(doc, "thead", null, el(doc, "tr", null, [t("lblProvider"), t("lblModel"), t("colDimsPresets"), t("colLicense"), t("colStatus")].map((h) => el(doc, "th", { text: h })))),
            el(doc, "tbody", null, dimProfiles.map((p) => el(doc, "tr", null,
              el(doc, "td", null, el(doc, "code", { text: p.provider })),
              el(doc, "td", { text: p.model }),
              el(doc, "td", { className: "pb-num", text: Array.isArray(p.presets) && p.presets.length ? p.presets.join(" · ") : (p.mode === "probe_required" ? t("lblRuntimeProbe") : "—") }),
              el(doc, "td", { text: p.license || (p.commercialUse === false ? t("lblNonCommercial") : "—") }),
              el(doc, "td", null, renderBadge(doc, p.current ? "current" : p.mode, lang)),
            ))),
          ),
        )
      : el(doc, "div", { className: "pb-empty", text: t("statusUnavailable") }),
  );

  // 2. Model Preparation (18 Pinned Profiles grouped by family + explicit license ack)
  const prepProgress = prep && Number(prep.bytesTotal) > 0
    ? el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
        el(doc, "div", { className: "pb-setting-inline pb-text-sm" },
          el(doc, "strong", { text: `${prep.profileId} (${prep.dimensions}d)` }),
          el(doc, "span", { className: "pb-num pb-muted", text: `${formatBytes(prep.bytesCompleted, lang)} / ${formatBytes(prep.bytesTotal, lang)} (${prep.artifactsCompleted ?? 0}/${prep.artifactsTotal ?? 0})` }),
        ),
        renderProgress(doc, prep.bytesCompleted, prep.bytesTotal, prep.state === "ready" ? "is-ok" : "is-warn"),
      )
    : null;

  const prepPanel = el(doc, "section", { className: "pb-panel" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
          t("embModelPrepTitle"),
          renderHelpTip(doc, { label: t("embModelPrepTitle"), body: t("helpModelPrep"), effect: t("effectReload"), t }),
          (pendingSet.has("embedding.profile") || pendingSet.has("modelPreparation.profile"))
            ? el(doc, "span", { className: "pb-pending-chip", text: t("pendingBadge") })
            : null,
        ),
        el(doc, "p", { className: "pb-panel-desc", text: t("embModelPrepDesc") }),
      ),
      renderBadge(doc, prep?.state || "not_configured", lang),
    ),
    prepProgress,
    prep?.errorCode ? el(doc, "div", { className: prep.state === "ready" ? "pb-banner is-warn" : "pb-banner is-danger", text: t("embFailureCode", { code: prep.errorCode }) }) : null,
    el(doc, "div", { className: "pb-grid-2" }, [...families.entries()].map(([familyName, entries]) => {
      const sorted = entries.slice().sort((a, b) => (b.dimensions || 0) - (a.dimensions || 0));
      const selectedProfileId = state.embFamilyPick[familyName]
        || sorted.find((e) => e.profile === prep?.profileId)?.profile
        || sorted.find((e) => e.recommended)?.profile
        || sorted[0].profile;
      const chosen = sorted.find((e) => e.profile === selectedProfileId) || sorted[0];
      const isCurrent = prep?.profileId === chosen.profile
        && ["ready", "downloading", "validating"].includes(prep?.state);
      const needsLicense = chosen.requiresLicenseAck === true || chosen.license === "CC-BY-NC-4.0";
      const licenseChecked = state.embLicenseAck.has(familyName);
      const busyKey = `emb.prep:${familyName}`;

      const locEmb = localizeEmbeddingProfile(chosen, lang);
      return el(doc, "article", { className: "pb-card" },
        el(doc, "div", { className: "pb-card-head" },
          el(doc, "div", null,
            el(doc, "h3", { className: "pb-card-title", text: locEmb.familyLabel || familyName }),
            el(doc, "div", { className: "pb-setting-help", text: locEmb.description }),
          ),
          isCurrent
            ? renderBadge(doc, "current", lang, t("embCurrentTarget"))
            : chosen.recommended
              ? renderBadge(doc, "ready", lang, t("embRecommended"))
              : chosen.defaultForNewStores
                ? renderBadge(doc, "info", lang, t("lblDefaultNewStores"))
                : null,
        ),
        el(doc, "div", { className: "pb-setting-row" },
          el(doc, "span", { className: "pb-muted", text: `${t("embSelectDim")} · ${chosen.license || "Open"}${chosen.sizeMb ? ` · ~${chosen.sizeMb} MB` : ""}` }),
          renderSegmented(doc, {
            ariaLabel: `${familyName}: ${t("embSelectDim")}`,
            value: chosen.profile,
            options: sorted.map((e) => ({ value: e.profile, label: `${e.dimensions}d` })),
            onChange: (profId) => {
              state.embFamilyPick[familyName] = profId;
              setState({});
            },
          }),
        ),
        needsLicense && canWriteAll && !isCurrent
          ? el(doc, "label", { className: "pb-checkbox-label" },
              el(doc, "input", {
                type: "checkbox",
                checked: licenseChecked,
                onChange: (e) => {
                  if (e.target.checked) state.embLicenseAck.add(familyName);
                  else state.embLicenseAck.delete(familyName);
                  setState({});
                },
              }),
              t("embLicenseRequired"),
            )
          : null,
        canWriteAll && !isCurrent
          ? el(doc, "div", { className: "pb-row" },
              el(doc, "button", {
                type: "button",
                className: "pb-btn pb-btn-sm pb-btn-primary",
                disabled: Boolean(busyKeys.has(busyKey) || (needsLicense && !licenseChecked)),
                text: busyKeys.has(busyKey) ? t("saving") : t("embPrepare"),
                onClick: () => runAction(busyKey, "embedding.profile", {
                  profile: chosen.profile,
                  ...(needsLicense ? { accept_license: "yes" } : {}),
                }),
              }),
            )
          : null,
      );
    })),
  );

  // 3. Re-Embedding Workflow Pipeline
  const migState = migration?.state || null;
  const hasConfirmation = (() => {
    const raw = controlUi?.reembeddingConfirmed;
    if (typeof raw === "boolean") return raw;
    if (Array.isArray(raw) && migration?.id) return raw.includes(migration.id);
    if (raw && typeof raw === "object" && migration?.id) return raw[migration.id] === true;
    return true; // Optimistic fallback on older backends that omit reembeddingConfirmed
  })();
  const prepReady = prep?.state === "ready" && typeof prep?.targetFingerprintId === "string" && prep.targetFingerprintId.length > 0;

  const actionNodes = [];
  const pushExpiredRecovery = () => {
    actionNodes.push(el(doc, "div", { className: "pb-banner is-warn", text: t("embExpiredConfirm") }));
    if (prepReady) {
      actionNodes.push(el(doc, "button", {
        type: "button",
        className: "pb-btn",
        disabled: busyKeys.has("reembed"),
        text: t("embPlanBtn"),
        onClick: () => runAction("reembed", "reembedding.plan", {}),
      }));
    }
  };

  const copyDriver = controlUi?.reembedding?.capabilities?.run === true;
  const adminNoticeNode = (!canAdminAll && canWriteAll && !copyDriver)
    ? el(doc, "div", {
        className: "pb-banner is-info",
        role: "status",
        "data-admin-required": "true",
      }, richText(doc, t("embAdminRequired")))
    : null;

  // With the background copy, the Embedding card above owns plan, start, pause, cancel, switch and rollback.
  if (canAdminAll && !copyDriver) {
    if (!migration?.id || ["completed", "failed", "rolled_back"].includes(migState)) {
      if (prepReady) {
        actionNodes.push(el(doc, "button", {
          type: "button",
          className: "pb-btn pb-btn-primary",
          disabled: busyKeys.has("reembed"),
          text: t("embPlanBtn"),
          onClick: () => runAction("reembed", "reembedding.plan", {}),
        }));
      } else {
        actionNodes.push(el(doc, "span", { className: "pb-muted", text: t("embNeedPrepared") }));
      }
      if (migState === "completed" && migration?.id) {
        actionNodes.push(el(doc, "button", {
          type: "button",
          className: "pb-btn pb-btn-danger",
          disabled: busyKeys.has("reembed"),
          text: t("embRollbackBtn"),
          onClick: () => confirmAction({
            title: t("embConfirmRollbackTitle"),
            body: t("embConfirmRollbackBody", { id: migration.id }),
            danger: true,
            onConfirm: () => runAction("reembed", "reembedding.rollback", { migration: migration.id }),
          }),
        }));
      }
    } else if (migState === "planned" || migState === "confirmed") {
      if (hasConfirmation) {
        actionNodes.push(el(doc, "button", {
          type: "button",
          className: "pb-btn pb-btn-primary",
          disabled: busyKeys.has("reembed"),
          text: t("embApplyBtn"),
          onClick: () => runAction("reembed", "reembedding.apply", { migration: migration.id }),
        }));
      } else {
        pushExpiredRecovery();
      }
    } else if (migState === "running" || migState === "validating") {
      if (hasConfirmation) {
        actionNodes.push(el(doc, "button", {
          type: "button",
          className: "pb-btn pb-btn-primary",
          disabled: busyKeys.has("reembed"),
          text: t("embResumeBtn"),
          onClick: () => runAction("reembed", "reembedding.resume", { migration: migration.id }),
        }));
      } else {
        pushExpiredRecovery();
      }
    } else if (migState === "ready_to_switch") {
      if (hasConfirmation) {
        actionNodes.push(el(doc, "button", {
          type: "button",
          className: "pb-btn pb-btn-primary",
          disabled: busyKeys.has("reembed"),
          text: t("embSwitchBtn"),
          onClick: () => confirmAction({
            title: t("embConfirmSwitchTitle"),
            body: t("embConfirmSwitchBody", { id: migration.id, dims: migration.targetDimensions ?? "?" }),
            danger: false,
            onConfirm: () => runAction("reembed", "reembedding.switch", { migration: migration.id }),
          }),
        }));
      } else {
        pushExpiredRecovery();
      }
    }
  }

  const reembedPanel = el(doc, "section", { className: "pb-panel" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
          t("embReembedTitle"),
          renderHelpTip(doc, {
            label: t("embReembedTitle"),
            body: t("helpReembed"),
            effect: migState === "ready_to_switch"
              ? t("effectMigrationSwitch")
              : (migState === "planned" || migState === "running" ? t("effectMigrationCopy") : t("effectDryRun")),
            t,
          }),
        ),
        el(doc, "p", { className: "pb-panel-desc", text: t("embReembedDesc") }),
      ),
      renderBadge(doc, migState || "next", lang),
    ),
    steps.length
      ? el(doc, "ol", { className: "pb-stepper" }, steps.map((step) => el(doc, "li", { className: `pb-step is-${step.state || "pending"}` },
          el(doc, "span", { className: "pb-step-title", text: localizeReembeddingStep(step, lang) }),
          renderBadge(doc, step.state || "pending", lang),
        )))
      : null,
    migration?.id
      ? el(doc, "article", { className: "pb-card" },
          el(doc, "dl", { className: "pb-dl" },
            el(doc, "dt", { text: t("lblMigrationId") }), el(doc, "dd", null, el(doc, "code", { text: migration.id })),
            el(doc, "dt", { text: t("colState") }), el(doc, "dd", null, renderBadge(doc, migration.state, lang)),
            el(doc, "dt", { text: t("lblProgress") }), el(doc, "dd", { className: "pb-num", text: `${formatNumber(migration.processed ?? 0, lang)} / ${formatNumber(migration.total ?? 0, lang)}` }),
            el(doc, "dt", { text: t("lblTargetDims") }), el(doc, "dd", { className: "pb-num", text: migration.targetDimensions ?? "—" }),
            el(doc, "dt", { text: t("lblTargetFingerprint") }), el(doc, "dd", null, el(doc, "code", { text: migration.targetFingerprint || "—" })),
            el(doc, "dt", { text: t("lblEstimate") }), el(doc, "dd", { text: formatBytes(migration.estimatedBytes, lang) }),
          ),
          Number(migration.total) > 0 ? renderProgress(doc, migration.processed, migration.total, migState === "completed" ? "is-ok" : "is-warn") : null,
          migration.failureCode
            ? el(doc, "div", { className: "pb-banner is-danger", text: t("embFailureCode", { code: migration.failureCode }) })
            : null,
        )
      : el(doc, "div", { className: "pb-empty", text: t("embNoMigration") }),
    adminNoticeNode,
    actionNodes.length ? el(doc, "div", { className: "pb-row" }, ...actionNodes) : null,
  );

  const embeddingCard = renderEmbeddingCard(doc, ctx);
  const instanceCard = renderInstanceCard(doc, ctx);
  const mediaCard = renderMediaCard(doc, ctx);
  return el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "16px" } },
    embeddingCard,
    instanceCard,
    mediaCard,
    spacePanel,
    prepPanel,
    reembedPanel,
  );
}

/* --------------------------------------------------------------------------
 * VIEW 6: Reminders & Decision
 * -------------------------------------------------------------------------- */
export function renderRemindersView(doc, ctx) {
  const { status, state, setState, t, lang, canWriteAll, busyKeys, runAction, confirmAction, settingsByCard } = ctx;
  const rd = status.reminderDecision || null;
  const remSettings = settingsByCard.get("reminders") || [];

  const modeLabel = (m) => ({
    auto: t("remModeAuto"),
    typesafe: t("remModeTypesafe"),
    jev: t("remModeJev"),
    custom: t("remModeJev"),
    local: t("remModeLocal"),
    parser: t("remModeParser"),
  }[m] || m || "—");

  let decisionPanel = null;
  if (rd) {
    const models = Array.isArray(rd.models) ? rd.models : [];
    const readyModels = models.filter((m) => m.state === "ready");
    const downloadBusy = models.some((m) => m.state === "downloading" || m.state === "validating");
    const writable = rd.writable === true && canWriteAll;
    const currentMode = rd.mode === "jev" && !rd.customConfigured ? "typesafe" : (rd.mode || "auto");
    const draftMode = state.remMode ?? currentMode;
    const modeChoices = ["auto", "typesafe", "local", "parser", ...(currentMode === "jev" ? ["jev"] : []),
      ...(rd.decision?.custom?.urlOk === true && currentMode !== "jev" ? ["custom"] : [])];

    const modeSelect = el(doc, "select", {
      className: "pb-select",
      disabled: !writable || busyKeys.has("rem.switch"),
      "aria-label": t("remModeLabel"),
      onChange: (e) => setState({ remMode: e.target.value }),
    }, modeChoices.map((m) => el(doc, "option", {
      value: m,
      selected: m === draftMode,
      disabled: m === "local" && readyModels.length === 0,
      text: modeLabel(m),
    })));

    const modelPool = readyModels.length ? readyModels : models;
    const modelActive = draftMode === "local" || draftMode === "auto";
    const defaultModel = state.remModel ?? (readyModels.find((m) => m.id === rd.selectedModel)?.id || readyModels[0]?.id || rd.selectedModel || models[0]?.id || "");
    const modelSelect = el(doc, "select", {
      className: "pb-select",
      disabled: !writable || !modelActive || readyModels.length === 0 || busyKeys.has("rem.switch"),
      "aria-label": t("remModelLabel"),
      onChange: (e) => setState({ remModel: e.target.value }, { silent: true }),
    }, modelPool.map((m) => el(doc, "option", { value: m.id, selected: m.id === defaultModel, text: m.label || m.id })));

    const threadVal = Number.isSafeInteger(rd.threads) ? String(rd.threads) : "";
    const threadsInput = el(doc, "input", {
      type: "number",
      className: "pb-input pb-num",
      min: "1",
      max: "1024",
      step: "1",
      value: state.remThreads ?? threadVal,
      disabled: !writable || busyKeys.has("rem.switch"),
      "aria-label": t("remThreadsLabel"),
      onInput: (e) => setState({ remThreads: e.target.value }, { silent: true }),
    });

    const applySelection = () => {
      if (typeof threadsInput.reportValidity === "function" && !threadsInput.reportValidity()) return;
      const payload = { choice: modeSelect.value };
      if (!modelSelect.disabled && modelSelect.value) payload.model = modelSelect.value;
      if (threadsInput.value.trim()) payload.threads = threadsInput.value.trim();
      runAction("rem.switch", "reminderDecision.switch", payload);
    };

    const statusLine = rd.enabled === false
      ? t("remAutoExtractOff")
      : `${t("remActiveRoute", { mode: modeLabel(currentMode), route: modeLabel(rd.route) })}${rd.typesafeAvailable ? "" : ` · ${t("remNoTypesafeKey")}`}`;

    decisionPanel = el(doc, "section", { className: "pb-panel" },
      el(doc, "div", { className: "pb-panel-head" },
        el(doc, "div", null,
          el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
            t("remTitle"),
            renderHelpTip(doc, { label: t("remTitle"), body: t("helpReminders"), effect: t("effectImmediate"), t }),
          ),
          el(doc, "p", { className: "pb-panel-desc", text: t("remSubtitle") }),
          el(doc, "div", { className: "pb-muted", style: { marginTop: "4px" }, text: statusLine }),
        ),
        renderBadge(doc, rd.enabled === false ? "disabled" : "ready", lang, modeLabel(rd.route)),
      ),
      !rd.supported ? el(doc, "div", { className: "pb-banner is-warn", text: t("remUnsupported") }) : null,
      writable
        ? el(doc, "div", { className: "pb-grid-3", style: { alignItems: "end" } },
            el(doc, "div", { className: "pb-setting-row" }, el(doc, "label", { className: "pb-setting-label", text: t("remModeLabel") }), modeSelect),
            el(doc, "div", { className: "pb-setting-row" }, el(doc, "label", { className: "pb-setting-label", text: t("remModelLabel") }), modelSelect),
            el(doc, "div", { className: "pb-setting-row" },
              el(doc, "label", { className: "pb-setting-label", text: t("remThreadsLabel") }),
              el(doc, "div", { className: "pb-setting-control" },
                threadsInput,
                el(doc, "button", {
                  type: "button",
                  className: "pb-btn pb-btn-primary",
                  disabled: busyKeys.has("rem.switch"),
                  text: busyKeys.has("rem.switch") ? t("saving") : t("remApply"),
                  onClick: applySelection,
                }),
              ),
            ),
          )
        : null,
      el(doc, "div", { className: "pb-table-wrap" },
        el(doc, "table", { className: "pb-table" },
          el(doc, "thead", null, el(doc, "tr", null, [t("lblModel"), t("colSize"), t("colLatency6t"), t("colLicense"), t("colStatus"), t("colActions")].map((h) => el(doc, "th", { text: h })))),
          el(doc, "tbody", null, models.map((m) => {
            const licOk = !m.requiresLicense || Boolean(m.acceptedAt) || state.remLicenseAck.has(m.id);
            const downloadable = writable && rd.supported && !downloadBusy && m.state !== "ready";
            const removable = writable && rd.supported && m.state !== "missing";
            const restartable = writable && rd.supported && m.runtimeState === "failed";
            const busyKey = `rem.model:${m.id}`;

            let statusCell;
            if (m.state === "downloading") {
              const pct = Math.min(100, Math.floor(100 * ((m.bytesCompleted || 0) / (m.bytesTotal || 1))));
              statusCell = el(doc, "div", { style: { minWidth: "150px", display: "flex", flexDirection: "column", gap: "4px" } },
                el(doc, "span", { className: "pb-num pb-text-sm", text: `${pct}% (${formatBytes(m.bytesCompleted, lang)} / ${formatBytes(m.bytesTotal, lang)})` }),
                renderProgress(doc, m.bytesCompleted, m.bytesTotal, "is-warn"),
              );
            } else if (m.state === "failed" || m.runtimeState === "failed") {
              statusCell = el(doc, "div", null,
                renderBadge(doc, "failed", lang),
                el(doc, "div", { className: "pb-muted", text: formatDecisionError(m.runtimeError || m.errorCode, lang) }),
              );
            } else {
              const st = m.runtimeState === "running" ? "running" : (m.runtimeState || m.state || "missing");
              statusCell = renderBadge(doc, st, lang);
            }

            const licenseNode = typeof m.licenseUrl === "string" && SAFE_HTTP_URL_RE.test(m.licenseUrl)
              ? el(doc, "a", { href: m.licenseUrl, target: "_blank", rel: "noopener noreferrer", text: m.license || "License" })
              : el(doc, "span", { text: m.license || "—" });

            return el(doc, "tr", null,
              el(doc, "th", { scope: "row" }, `${m.label || m.id}${m.id === "d1-2b" ? ` (${t("embRecommended")})` : ""}`),
              el(doc, "td", { className: "pb-num", text: formatBytes(m.size, lang) }),
              el(doc, "td", { className: "pb-num pb-text-sm", text: `~${m.seconds ?? "?"} s / +${m.timeSeconds ?? "?"} s` }),
              el(doc, "td", null, licenseNode),
              el(doc, "td", null, statusCell),
              el(doc, "td", null, el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
                downloadable && m.requiresLicense && !m.acceptedAt
                  ? el(doc, "label", { className: "pb-checkbox-label" },
                      el(doc, "input", {
                        type: "checkbox",
                        checked: state.remLicenseAck.has(m.id),
                        onChange: (e) => {
                          if (e.target.checked) state.remLicenseAck.add(m.id);
                          else state.remLicenseAck.delete(m.id);
                          setState({});
                        },
                      }),
                      t("remLicenseCheck"),
                    )
                  : null,
                el(doc, "div", { className: "pb-row" },
                  downloadable
                    ? el(doc, "button", {
                        type: "button",
                        className: "pb-btn pb-btn-sm pb-btn-primary",
                        disabled: busyKeys.has(busyKey) || !licOk,
                        text: m.state === "interrupted" ? t("remResumeDownload") : t("remDownload"),
                        onClick: () => runAction(busyKey, "reminderDecision.download", {
                          model: m.id,
                          ...(m.requiresLicense ? { accept_license: "yes" } : {}),
                        }),
                      })
                    : null,
                  restartable
                    ? el(doc, "button", {
                        type: "button",
                        className: "pb-btn pb-btn-sm",
                        disabled: busyKeys.has(busyKey),
                        text: t("remRestart"),
                        onClick: () => runAction(busyKey, "reminderDecision.restart", {}),
                      })
                    : null,
                  removable
                    ? el(doc, "button", {
                        type: "button",
                        className: "pb-btn pb-btn-sm pb-btn-danger",
                        disabled: busyKeys.has(busyKey),
                        text: t("remRemove"),
                        onClick: () => confirmAction({
                          title: t("remConfirmRemoveTitle"),
                          body: t(rd.mode === "local" && m.id === rd.selectedModel ? "remConfirmRemoveBody" : "remConfirmRemoveUnusedBody", { model: m.label || m.id }),
                          danger: true,
                          onConfirm: () => runAction(busyKey, "reminderDecision.remove", { model: m.id }),
                        }),
                      })
                    : null,
                ),
              )),
            );
          })),
        ),
      ),
    );
  }

  const settingsPanel = remSettings.length
    ? el(doc, "section", { className: "pb-panel" },
        el(doc, "h2", { className: "pb-panel-title", text: t("remSettingsTitle") }),
        el(doc, "div", { className: "pb-grid-2" }, remSettings.map((s) => el(doc, "article", { className: "pb-card" }, renderSettingControl(doc, s, ctx)))),
      )
    : null;

  return el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "16px" } },
    decisionPanel || el(doc, "div", { className: "pb-empty", text: t("statusUnavailable") }),
    settingsPanel,
  );
}

/* --------------------------------------------------------------------------
 * VIEW 7: Workspaces, Obsidian & Credentials
 * -------------------------------------------------------------------------- */
export function renderWorkspacesView(doc, ctx) {
  const { status, state, setState, t, lang, hostUrls, copyText } = ctx;
  const matrix = status.workspaceMatrix || {};
  const overrides = Array.isArray(matrix.overrides) ? matrix.overrides : [];
  const effects = Array.isArray(matrix.disabledWorkspaceEffects) ? matrix.disabledWorkspaceEffects : [];
  const wq = (state.wsQuery || "").trim().toLowerCase();
  const filteredWs = overrides.filter((o) => !wq || `${o.agentId} ${o.workspace}`.toLowerCase().includes(wq));

  const wsPanel = el(doc, "section", { className: "pb-panel" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title", text: t("wsMatrixTitle") }),
        el(doc, "p", { className: "pb-panel-desc", text: t("wsMatrixDesc") }),
      ),
      renderBadge(doc, matrix.defaultEnabled === false ? "disabled" : "enabled", lang),
    ),
    overrides.length
      ? [
          el(doc, "input", {
            type: "search",
            className: "pb-input",
            style: { maxWidth: "280px" },
            placeholder: t("wsSearch"),
            value: state.wsQuery || "",
            "data-focus-key": "ws-search",
            onInput: (e) => setState({ wsQuery: e.target.value }, { preserveFocusKey: "ws-search" }),
          }),
          el(doc, "div", { className: "pb-table-wrap" },
            el(doc, "table", { className: "pb-table" },
              el(doc, "thead", null, el(doc, "tr", null, [t("colAgent"), t("colWorkspace"), "PLUR1BUS", t("lblRevision")].map((h) => el(doc, "th", { text: h })))),
              el(doc, "tbody", null, filteredWs.map((o) => el(doc, "tr", null,
                el(doc, "td", null, el(doc, "code", { text: o.agentId })),
                el(doc, "td", null, el(doc, "code", { text: o.workspace })),
                el(doc, "td", null, renderBadge(doc, o.enabled === false ? "disabled" : "enabled", lang)),
                el(doc, "td", { className: "pb-num", text: String(o.revision ?? 0) }),
              ))),
            ),
          ),
        ]
      : el(doc, "div", { className: "pb-empty", text: t("wsEmpty") }),
    effects.length
      ? el(doc, "div", { className: "pb-muted" },
          el(doc, "strong", { text: `${t("wsPausedEffects")}: ` }),
          ...effects.flatMap((ef, i) => [i ? " · " : null, el(doc, "code", { text: localizePausedHook(ef, lang) })]),
        )
      : null,
  );

  // Obsidian Vault Bridge
  const vault = status.obsidianVault || {};
  const activeNoReceipt = vault.configured === true && vault.confirmationRequired === false;
  const vaultState = vault.confirmed === true || activeNoReceipt ? "ready" : vault.configured === true ? "degraded" : "unavailable";
  const cmds = Array.isArray(vault.commands) ? vault.commands : [];

  const obsPanel = el(doc, "section", { className: "pb-panel" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title", text: t("obsTitle") }),
        el(doc, "p", { className: "pb-panel-desc", text: `${t("lblObsidianCounts", { configured: vault.configuredCount ?? (vault.configured ? 1 : 0), candidates: vault.candidates ?? 0 })} ${t("obsPathNote")}` }),
      ),
      renderBadge(doc, vaultState, lang),
    ),
    cmds.length
      ? el(doc, "div", { className: "pb-table-wrap" },
          el(doc, "table", { className: "pb-table" },
            el(doc, "thead", null, el(doc, "tr", null, [t("colCommand"), t("colPurpose"), ""].map((h) => el(doc, "th", { text: h })))),
            el(doc, "tbody", null, cmds.map((c) => {
              const btn = el(doc, "button", {
                type: "button",
                className: "pb-btn pb-btn-sm",
                text: t("obsCopy"),
                onClick: () => copyText(c.command || "", btn),
              });
              return el(doc, "tr", null,
                el(doc, "td", null, el(doc, "code", { text: c.command || "" })),
                el(doc, "td", { text: localizeObsidianCommand(c, lang) }),
                el(doc, "td", null, btn),
              );
            })),
          ),
        )
      : null,
  );

  // Credential Readiness (all 8+ projected + captureChunkingJev + remindersJev)
  const creds = status.credentials || {};
  const cc = status.captureChunking || {};
  const credRows = CREDENTIAL_META.map(([key, label, defPath, purpose]) => {
    let info = creds[key];
    if (!info && key === "captureChunkingJev") {
      info = {
        status: cc.jevKey === true ? "configured" : "missing",
        source: cc.jevKeySource === "config" ? "plaintext" : cc.jevKeySource === "environment" ? "env" : null,
        path: defPath,
      };
    }
    if (!info && key === "remindersJev") {
      const rd = status.reminderDecision;
      if (rd) {
        info = {
          status: rd.typesafeAvailable ? "configured" : "missing",
          source: rd.typesafeAvailable ? "env" : null,
          path: defPath,
        };
      }
    }
    if (!info) return null;
    const locCred = localizeCredential(key, label, purpose, lang);
    const rawSource = typeof info.source === "string" && info.source ? info.source : null;
    const badgeKey = rawSource === "host_route" ? "host_route" : (info.status || "missing");
    const sourceText = rawSource === "host_route" ? t("srcHostRoute")
      : rawSource === "env_default" ? t("srcEnvDefault")
        : rawSource === "env_unused" ? t("srcEnvUnused")
        : rawSource === "plaintext" ? t("srcPlaintext")
          : rawSource === "env" ? t("srcEnv")
            : rawSource === "store" ? t("srcStore")
              : rawSource === "file" ? t("srcFile")
                : rawSource === "exec" ? t("srcExec")
                  : rawSource || (info.status === "not_required" ? t("srcNoKeyNeeded") : "—");
    const pathText = rawSource === "env_default" ? `env ${info.path || defPath}` : (info.path || defPath);
    return el(doc, "tr", null,
      el(doc, "th", { scope: "row" },
        el(doc, "div", { text: locCred.label }),
        el(doc, "div", { className: "pb-setting-help", text: locCred.purpose }),
        el(doc, "code", { text: pathText }),
      ),
      el(doc, "td", null, renderBadge(doc, badgeKey, lang)),
      el(doc, "td", { text: sourceText }),
    );
  }).filter(Boolean);

  const credPanel = el(doc, "section", { className: "pb-panel" },
    el(doc, "div", { className: "pb-panel-head" },
      el(doc, "div", null,
        el(doc, "h2", { className: "pb-panel-title pb-title-with-help" },
          t("credTitle"),
          renderHelpTip(doc, { label: t("credTitle"), body: t("helpCredentials"), effect: t("effectReadOnly"), t }),
        ),
        el(doc, "p", { className: "pb-panel-desc", text: t("credDesc") }),
      ),
      el(doc, "div", { className: "pb-row" },
        el(doc, "a", { className: "pb-btn pb-btn-sm", href: hostUrls.config, text: t("openConfig") }),
        el(doc, "a", { className: "pb-btn pb-btn-sm pb-btn-primary", href: hostUrls.secrets, text: t("openSecrets") }),
      ),
    ),
    el(doc, "div", { className: "pb-table-wrap" },
      el(doc, "table", { className: "pb-table" },
        el(doc, "thead", null, el(doc, "tr", null, [t("colCapability"), t("colStatus"), t("colSource")].map((h) => el(doc, "th", { text: h })))),
        el(doc, "tbody", null, credRows),
      ),
    ),
  );

  return el(doc, "div", { style: { display: "flex", flexDirection: "column", gap: "16px" } },
    wsPanel,
    obsPanel,
    credPanel,
  );
}
