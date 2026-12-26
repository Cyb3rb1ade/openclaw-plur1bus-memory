/**
 * dist/control-ui/jev-key/app.js
 *
 * Native OpenClaw Control UI SPA for PLUR1BUS.
 * Zero external dependencies, plain browser ESM, Light DOM safe.
 */

import {
  createTranslator,
  formatRelativeAge,
  localizeCard,
  localizeRpcResult,
  localizeSetting,
  normalizeLang,
  statusLabel,
} from "./i18n.js";
import { injectNativeStyles } from "./styles.js";
import {
  el,
  FALLBACK_CARD_CATEGORY,
  renderBadge,
  renderConfirmBody,
  renderEmbeddingsView,
  renderFeaturesView,
  mediaResultDetails,
  mediaResultSummary,
  renderHelpTip,
  renderModelsView,
  renderOverviewView,
  renderRemindersView,
  renderSkillsView,
  renderWorkspacesView,
  VIEW_IDS,
} from "./views.js";

const ACTIVE_POLL_MS = 3_000;
const IDLE_POLL_MS = 20_000;
const TOAST_TTL_MS = 6_500;
const RELOAD_STALE_MS = 90_000;
const MAX_TELEMETRY_SAMPLES = 24;
const CADENCE_STORAGE_KEY = "plur1bus:liveCadence";
export const LIVE_CADENCE_OPTIONS = Object.freeze(["auto", "3000", "10000", "30000", "paused"]);
export const CONTROL_UI_ACTION_METHOD = "plur1bus.control.action";
export const CONTROL_UI_ADMIN_ACTION_METHOD = "plur1bus.control.adminAction";
/** 7.27.0 (S-5): dismiss the skill-default banner (operator.write, any write mode; changes no config). */
export const CONTROL_UI_SKILL_NOTICE_METHOD = "plur1bus.control.dismissSkillNotice";
/** Read-only status of the shared inference instance (operator.read); only asked while `status.localInference` exists. */
export const INSTANCE_STATUS_METHOD = "plur1bus.instance.status";
/** Media space (7.27.0): status is operator.read, every change operator.admin; the server refuses a read-scope caller whatever the page shows. */
export const MEDIA_STATUS_METHOD = "plur1bus.media.status";
export const MEDIA_ADMIN_METHOD = "plur1bus.media.admin";
const MEDIA_ADMIN_METHODS = new Set([MEDIA_ADMIN_METHOD, "plur1bus.instance.admin"]);
// Every instance action is admin tier: it changes addresses memory texts go to, starts processes or downloads files.
export const INSTANCE_CONTROL_ACTIONS = Object.freeze([
  "instance.use", "instance.add", "instance.remove", "instance.probe", "instance.egress.ack", "instance.egress.revoke",
  "instance.install", "instance.cancel", "instance.uninstall", "instance.start", "instance.stop", "instance.restart",
]);
export const ADMIN_CONTROL_ACTIONS = new Set([
  ...INSTANCE_CONTROL_ACTIONS,
  "reembedding.plan",
  "reembedding.apply",
  "reembedding.resume",
  "reembedding.switch",
  "reembedding.rollback",
  "reembedding.estimate",
  "reembedding.run",
  "reembedding.pause",
  "reembedding.cancel",
  "reembedding.discard",
  "reembedding.switchback",
  "reembedding.neorun",
  "reembedding.neopause",
  "reembedding.neoskip",
  "reembedding.catchup",
  "reembedding.cleanup",
  "reembedding.egress.ack",
  "reembedding.egress.revoke",
]);
// Approving, declining or withdrawing a mined skill changes the agent's active
// instructions: admin-tier like the server's `controlActionTier`.
export const ADMIN_SKILL_CONTROL_ACTIONS = new Set(["skill.approve", "skill.reject", "skill.retire", "skill.restoreApprove", "skill.draft.apply", "skill.draft.discard", "skill.default.apply"]);

/**
 * Whether one dashboard action needs operator.admin. Mirrors the server's
 * `controlActionTier`: re-embedding steps, skill approve/reject/retire, a guarded setting (the catalog marks
 * it), and a switch to the custom remote reranker.
 * @param {string} action Dashboard action id.
 * @param {object} [payload] Action payload.
 * @param {Array<object>} [settingsCatalog] `controlUi.settingsCatalog`.
 * @returns {boolean}
 */
export function isAdminControlAction(action, payload = {}, settingsCatalog = []) {
  if (ADMIN_CONTROL_ACTIONS.has(action) || ADMIN_SKILL_CONTROL_ACTIONS.has(action)) return true;
  if (action === "setting.set") {
    const entry = Array.isArray(settingsCatalog) ? settingsCatalog.find((item) => item?.id === payload?.setting) : null;
    return entry?.guarded === true;
  }
  if (action === "reranker.set") return payload?.choice === "remote";
  return false;
}

/**
 * Compute next poll interval in milliseconds for the user's selected cadence.
 * Returns `null` when live auto-reload is paused.
 */
export function resolvePollDelayMs(cadence, status, controlUi, media = null) {
  if (cadence === "paused") return null;
  if (cadence === "3000") return 3_000;
  if (cadence === "10000") return 10_000;
  if (cadence === "30000") return 30_000;
  return isLiveActivityActive(status, controlUi, media) ? ACTIVE_POLL_MS : IDLE_POLL_MS;
}

function readSavedCadence(win) {
  try {
    const raw = win?.sessionStorage?.getItem?.(CADENCE_STORAGE_KEY);
    return LIVE_CADENCE_OPTIONS.includes(raw) ? raw : "auto";
  } catch {
    return "auto";
  }
}

function saveCadence(win, cadence) {
  try {
    win?.sessionStorage?.setItem?.(CADENCE_STORAGE_KEY, cadence);
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

function recordTelemetrySample(list, snapshot) {
  if (!snapshot?.status) return list;
  const byAgent = Array.isArray(snapshot.status.memoryHealth?.cards?.byAgent)
    ? snapshot.status.memoryHealth.cards.byAgent
    : [];
  // null = unknown, as in the KPI tiles: a 0 here would draw a rise that never happened.
  const counted = byAgent.filter((e) => Number.isSafeInteger(e?.cards));
  const totalCards = counted.length ? counted.reduce((sum, e) => sum + e.cards, 0) : null;
  const runningFeatures = (Array.isArray(snapshot.featureCards) ? snapshot.featureCards : [])
    .filter((c) => c.effective === true).length;
  const pendingUnknown = snapshot.pendingStatus === "unreadable" || snapshot.pendingStatus === "missing";
  const pendingCount = pendingUnknown ? null : Array.isArray(snapshot.pendingIds) ? snapshot.pendingIds.length : 0;
  const watch = snapshot.status.healthWatch || {};
  const llmFail = (Array.isArray(watch.llm?.failures) ? watch.llm.failures : []).reduce((s, r) => s + (Number(r.count) || 0), 0);
  const gwSig = (Array.isArray(watch.gateway?.signals) ? watch.gateway.signals : []).reduce((s, r) => s + (Number(r.count) || 0), 0);
  const next = [
    ...list,
    { ts: Date.now(), totalCards, runningFeatures, pendingCount, signalsCount: llmFail + gwSig },
  ];
  return next.length > MAX_TELEMETRY_SAMPLES ? next.slice(-MAX_TELEMETRY_SAMPLES) : next;
}

function formatElapsedLabel(lastFetchedAt, nowMs, t) {
  if (!lastFetchedAt) return t("liveStatusFetching");
  const sec = Math.max(0, Math.floor((nowMs - lastFetchedAt) / 1000));
  if (sec < 3) return t("liveUpdatedJustNow");
  if (sec < 60) return t("liveUpdatedSec", { s: sec });
  return t("liveUpdatedMin", { m: Math.floor(sec / 60) });
}

// Attributes that name a field across renders, most specific first.
const FIELD_NAME_ATTRIBUTES = Object.freeze(["data-focus-key", "data-draft-key", "data-media-field", "data-instance-field", "aria-label"]);

const NAV_ITEMS = Object.freeze([
  { id: "overview", labelKey: "navOverview" },
  { id: "features", labelKey: "navFeatures" },
  { id: "models", labelKey: "navModels" },
  { id: "skills", labelKey: "navSkills" },
  { id: "embeddings", labelKey: "navEmbeddings" },
  { id: "reminders", labelKey: "navReminders" },
  { id: "workspaces", labelKey: "navWorkspaces" },
]);

/**
 * Resolve same-origin OpenClaw host navigation URLs respecting host.basePath.
 * @param {object} host
 * @returns {{ config: string, secrets: string }}
 */
export function resolveHostUrls(host) {
  let base = typeof host?.basePath === "string" ? host.basePath.trim() : "";
  if (base === "/") base = "";
  if (base && !base.startsWith("/")) base = `/${base}`;
  base = base.replace(/\/+$/, "");
  // Reject protocol-relative or suspicious base paths.
  if (base.startsWith("//") || /[\u0000-\u001f\u007f]/.test(base)) base = "";
  return {
    config: `${base}/settings/general`,
    secrets: `${base}/settings/secrets`,
  };
}

/**
 * Normalize responses from `plur1bus.control.status` across both current
 * `{ status, controlUi }` and older `{ status }` (or direct status) servers.
 * @param {unknown} raw
 */
export function normalizeStatusPayload(raw) {
  const envelope = raw && typeof raw === "object" ? raw : {};
  const status = envelope.status && typeof envelope.status === "object"
    ? envelope.status
    : (envelope.schemaVersion || envelope.features || envelope.featureCards ? envelope : null);
  const controlUi = envelope.controlUi && typeof envelope.controlUi === "object"
    ? envelope.controlUi
    : null;

  const writeMode = controlUi?.writeMode === "all" || controlUi?.writeMode === "reranker"
    ? controlUi.writeMode
    : "off";

  // Build unified settings map grouped by card id.
  // Live values come from `status.settings.byCard`; metadata enrichment comes
  // from `controlUi.settingsCatalog` when present.
  const catalogById = new Map();
  if (Array.isArray(controlUi?.settingsCatalog)) {
    for (const item of controlUi.settingsCatalog) {
      if (item && typeof item.id === "string") catalogById.set(item.id, item);
    }
  }

  const settingsByCard = new Map();
  const seenSettingIds = new Set();
  const rawByCard = status?.settings?.byCard && typeof status.settings.byCard === "object"
    ? status.settings.byCard
    : {};

  for (const [cardId, list] of Object.entries(rawByCard)) {
    if (!Array.isArray(list)) continue;
    const mergedList = [];
    for (const entry of list) {
      if (!entry || typeof entry.id !== "string") continue;
      seenSettingIds.add(entry.id);
      const cat = catalogById.get(entry.id);
      mergedList.push({
        ...(cat || {}),
        ...entry,
        card: entry.card || cat?.card || cardId,
        tier: entry.tier || cat?.tier || "primary",
        help: entry.help || entry.hint || cat?.help || cat?.hint || "",
        unit: entry.unit || cat?.unit || "",
        valueLabels: entry.valueLabels || cat?.valueLabels || null,
      });
    }
    if (mergedList.length) settingsByCard.set(cardId, mergedList);
  }

  // Include any catalog-only entries not present in status.settings.byCard
  for (const cat of catalogById.values()) {
    if (seenSettingIds.has(cat.id)) continue;
    const cardId = cat.card || "runtime";
    if (!settingsByCard.has(cardId)) settingsByCard.set(cardId, []);
    settingsByCard.get(cardId).push({
      ...cat,
      value: cat.defaultValue ?? null,
    });
  }

  const allSettings = [...settingsByCard.values()].flat();

  // Merge feature cards from status.featureCards + controlUi.featureCards metadata.
  const cardMetaById = new Map();
  if (Array.isArray(controlUi?.featureCards)) {
    for (const c of controlUi.featureCards) {
      if (c && typeof c.id === "string") cardMetaById.set(c.id, c);
    }
  }
  const rawCards = Array.isArray(status?.featureCards)
    ? status.featureCards
    : (Array.isArray(controlUi?.featureCards) ? controlUi.featureCards : []);
  const featureCards = rawCards.map((card) => {
    const meta = cardMetaById.get(card.id);
    return {
      ...(meta || {}),
      ...card,
      category: card.category || meta?.category || FALLBACK_CARD_CATEGORY[card.id] || "runtime",
    };
  });

  // Pending reload state (handles both `status.pending` and alias `status.pendingChanges`)
  const rawPending = status?.pending || status?.pendingChanges || null;
  const pendingIds = Array.isArray(rawPending?.ids)
    ? rawPending.ids.filter((id) => typeof id === "string" && id)
    : Array.isArray(rawPending)
      ? rawPending.filter((id) => typeof id === "string" && id)
      : [];
  const pendingSet = new Set(pendingIds);
  const pendingStatus = typeof rawPending?.status === "string" ? rawPending.status : (pendingIds.length ? "ok" : "unknown");
  const pendingSavedAt = typeof rawPending?.savedAt === "number" && Number.isFinite(rawPending.savedAt)
    ? rawPending.savedAt
    : null;

  return {
    status,
    controlUi,
    writeMode,
    featureCards,
    settingsByCard,
    allSettings,
    pendingIds,
    pendingSet,
    pendingStatus,
    pendingSavedAt,
  };
}

/**
 * Whether the media re-embedding is working: a copy pass is active or a switch or way back is under way (the card then refreshes every 3 s).
 * @param {object|null} media The media status answer (`state.media.data`).
 * @returns {boolean}
 */
export function isMediaReembedActive(media) {
  const latest = media?.reembed?.latest;
  if (!latest || typeof latest !== "object") return false;
  return latest.progress?.active === true || latest.state === "switching" || latest.state === "rolling_back" || latest.state === "rollback_planned";
}

/**
 * Determine whether live high-frequency (3s) polling should be active.
 * @param {object|null} status
 * @param {object|null} controlUi
 * @returns {boolean}
 */
export function isLiveActivityActive(status, controlUi, media = null) {
  if (isMediaReembedActive(media)) return true;
  if (!status || typeof status !== "object") return false;
  if (controlUi?.compaction?.active) return true;
  if (controlUi?.reembedding?.active) return true;
  if (controlUi?.reembedding?.neo?.active) return true;
  const prepState = status.modelPreparation?.state;
  if (prepState === "downloading" || prepState === "validating") return true;
  const migState = status.reembeddingWorkflow?.migration?.state || status.migration?.state;
  if (migState === "running" || migState === "validating" || migState === "switching" || migState === "rolling_back") {
    return true;
  }
  const rdModels = Array.isArray(status.reminderDecision?.models) ? status.reminderDecision.models : [];
  if (rdModels.some((m) => m?.state === "downloading" || m?.state === "validating")) return true;
  return false;
}

/**
 * Build searchable items for the Cmd/Ctrl+K Command Palette.
 */
export function buildCommandPaletteItems({ status, featureCards = [], allSettings = [], t, lang = "en" }) {
  const items = [];

  for (const nav of NAV_ITEMS) {
    items.push({
      kind: "view",
      group: t("cmdKViews"),
      title: t(nav.labelKey),
      subtitle: nav.id,
      search: `${t(nav.labelKey)} ${nav.id}`.toLowerCase(),
      target: { tab: nav.id },
    });
  }

  for (const card of featureCards) {
    const loc = localizeCard(card, lang);
    items.push({
      kind: "feature",
      group: t("cmdKFeatures"),
      title: loc.label || card.label || card.id,
      subtitle: loc.purpose || card.purpose || card.category || card.id,
      search: `${loc.label} ${card.label || ""} ${card.id} ${loc.purpose} ${card.purpose || ""} ${card.category || ""}`.toLowerCase(),
      target: { tab: "features", featureQuery: loc.label || card.label || card.id, featureCategory: "all" },
    });
  }

  for (const setting of allSettings) {
    const loc = localizeSetting(setting, lang);
    const destTab = setting.card === "reminders"
      ? "reminders"
      : setting.card === "llm-tasks"
        ? "models"
        : "features";
    items.push({
      kind: "setting",
      group: t("cmdKSettings"),
      title: loc.label || setting.label || setting.id,
      subtitle: `${setting.id}${setting.tier === "advanced" ? ` · ${t("lblAdvancedTag")}` : ""}`,
      search: `${loc.label} ${setting.label || ""} ${setting.id} ${setting.card || ""} ${loc.help} ${setting.help || setting.hint || ""}`.toLowerCase(),
      target: {
        tab: destTab,
        featureQuery: destTab === "features" ? setting.id : "",
        featureCategory: "all",
        openDrawer: setting.tier === "advanced" && setting.card ? `adv:${setting.card}` : null,
        focusSettingId: setting.id,
      },
    });
  }

  const agentIds = new Set([
    ...(Array.isArray(status?.chatModels?.agents) ? status.chatModels.agents.map((a) => a.id) : []),
    ...(Array.isArray(status?.featureModels?.agents) ? status.featureModels.agents.map((a) => a.id) : []),
  ]);
  for (const id of agentIds) {
    const label = status?.chatModels?.agents?.find((a) => a.id === id)?.label
      || status?.featureModels?.agents?.find((a) => a.id === id)?.label
      || id;
    items.push({
      kind: "agent",
      group: t("cmdKAgents"),
      title: label !== id ? `${label} (${id})` : id,
      subtitle: t("lblModelsTemperamentSub"),
      search: `${label} ${id} agent model temperament`.toLowerCase(),
      target: { tab: "models", selectedAgent: id },
    });
  }

  for (const ws of Array.isArray(status?.skillWorkshop?.workspaces) ? status.skillWorkshop.workspaces : []) {
    for (const ag of Array.isArray(ws.agents) ? ws.agents : []) {
      for (const prop of Array.isArray(ag.proposals) ? ag.proposals : []) {
        items.push({
          kind: "skill",
          group: t("cmdKSkills"),
          title: prop.title || prop.skillName || prop.id,
          subtitle: `${ag.agentId} · ${statusLabel(prop.status || "pending_review", lang)}`,
          search: `${prop.title || ""} ${prop.skillName || ""} ${prop.category || ""} ${ag.agentId}`.toLowerCase(),
          target: { tab: "skills", skillsTab: "all", skillsQuery: prop.skillName || prop.title || "" },
        });
      }
    }
  }

  return items;
}

/**
 * Mount the native PLUR1BUS Control UI SPA into an OpenClaw Light DOM container.
 * @param {HTMLElement} container
 * @param {object} initialContext OpenClaw native page mount context `{ host, signal, props, presented, reportError }`
 */
export function mountPlur1busApp(container, initialContext = {}) {
  const doc = container?.ownerDocument || (typeof document !== "undefined" ? document : null);
  const win = doc?.defaultView || (typeof window !== "undefined" ? window : null);
  if (!container || !doc) {
    return { update() {}, focus() {}, dispose() {} };
  }

  let ctx = initialContext;
  let host = ctx?.host || null;
  let disposed = false;
  let pollTimer = null;
  let elapsedTimer = null;
  let fetchInFlight = null;
  let fetchSeq = 0;
  let instanceSeq = 0;
  let mediaSeq = 0;
  let nextToastId = 1;
  const toastTimers = new Map();
  let unsubscribeHost = null;
  let liveElapsedNode = null;

  const releaseStyles = injectNativeStyles(doc);
  const root = el(doc, "div", { className: "plur1bus-app", tabindex: "-1" });
  container.textContent = "";
  container.appendChild(root);

  const initialTab = VIEW_IDS.includes(ctx?.props?.tab) ? ctx.props.tab : "overview";
  const initialAgent = typeof ctx?.props?.agent === "string" && ctx.props.agent ? ctx.props.agent : "all";

  const state = {
    tab: initialTab,
    selectedAgent: initialAgent,
    langOverride: null,
    // Loading & RPC snapshot
    loading: true,
    refreshing: false,
    error: null,
    lastFetchedAt: 0,
    liveCadence: readSavedCadence(win),
    telemetry: [],
    snapshot: normalizeStatusPayload(null),
    // 7.27.0: status of the shared inference instance ({data, error}); stays null without a `localInference` block.
    instance: null,
    // 7.27.0: status of the media space ({data, error}); asked of every connected host (operator.read); only administrators see buttons.
    media: null,
    // 7.27.0: text fields of the media card and the last answer of an administrator action (codes and numbers only).
    mediaDraft: {},
    mediaLast: null,
    instDraft: {},
    // UI state preserved across refreshes
    partitionTab: "agents",
    partitionQuery: "",
    partitionHideZero: false,
    partitionSort: "cards",
    partitionSortDir: "desc",
    partitionChartMetric: "cards",
    featureCategory: "all",
    featureFilter: "all",
    featureQuery: typeof ctx?.props?.q === "string" ? ctx.props.q : "",
    supersessionQuery: "",
    taskQuery: "",
    taskOnlyOverrides: false,
    skillsTab: "",
    skillsQuery: "",
    wsQuery: "",
    rerankerBaseUrl: "",
    rerankerProtocol: "",
    rerankerModel: "",
    remMode: undefined,
    remModel: undefined,
    remThreads: undefined,
    openDrawers: new Set(),
    embFamilyPick: {},
    embLicenseAck: new Set(),
    remLicenseAck: new Set(),
    pendingExpanded: false,
    // Overlays
    cmdKOpen: false,
    cmdKQuery: "",
    cmdKIndex: 0,
    confirmDialog: null,
    // Live feedback
    toasts: [],
    busyKeys: new Set(),
  };

  function effectiveLang() {
    if (state.langOverride) return state.langOverride;
    const serverLang = state.snapshot.status?.language;
    if (serverLang === "de" || serverLang === "en") return serverLang;
    return normalizeLang(host?.locale || win?.navigator?.language || "en");
  }

  function isConnected() {
    return host?.connection ? host.connection.connected !== false : true;
  }

  function hostCanWrite() {
    return host?.connection ? host.connection.canWrite === true : false;
  }

  function hostCanAdmin() {
    if (!host?.connection) return false;
    if (typeof host.connection.canAdmin === "boolean") return host.connection.canAdmin;
    return Array.isArray(host.connection.scopes) && host.connection.scopes.includes("operator.admin");
  }

  function computeWriteGates() {
    const connected = isConnected();
    const canWrite = hostCanWrite();
    const canAdmin = hostCanAdmin();
    const mode = state.snapshot.writeMode;
    return {
      connected,
      canWrite,
      canAdmin,
      writeMode: mode,
      canWriteReranker: connected && canWrite && (mode === "reranker" || mode === "all"),
      canWriteAll: connected && canWrite && mode === "all",
      canAdminAll: connected && canAdmin && mode === "all",
    };
  }

  function syncUrl() {
    try {
      if (typeof host?.navigation?.openPage === "function") {
        const params = { tab: state.tab };
        if (state.tab === "models" && state.selectedAgent && state.selectedAgent !== "all") {
          params.agent = state.selectedAgent;
        }
        host.navigation.openPage({ id: "plur1bus", params }, { replace: true });
      }
    } catch {
      // Navigation sync is best-effort only.
    }
  }

  function pushToast(text, tone = "is-ok") {
    if (!text) return;
    const id = nextToastId++;
    state.toasts = [...state.toasts.slice(-3), { id, text: String(text), tone }];
    renderToastsOnly();
    const timer = setTimeout(() => {
      dismissToast(id);
    }, TOAST_TTL_MS);
    timer?.unref?.();
    toastTimers.set(id, timer);
  }

  function dismissToast(id) {
    const timer = toastTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimers.delete(id);
    }
    const before = state.toasts.length;
    state.toasts = state.toasts.filter((toast) => toast.id !== id);
    if (state.toasts.length !== before && !disposed) renderToastsOnly();
  }

  function isUserEditing() {
    const active = doc.activeElement;
    if (!active || !root.contains(active)) return false;
    if (typeof active.getAttribute === "function" && active.getAttribute("data-live-cadence") === "true") {
      return false;
    }
    const tag = String(active.tagName || "").toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  /** Unsaved field values, keyed by `data-draft-key`. Read from the page at each render, so a typed secret never enters `state`. */
  function collectFieldDrafts() {
    const drafts = new Map();
    for (const node of root.querySelectorAll("[data-draft-key]")) {
      const key = node.getAttribute("data-draft-key");
      if (!drafts.has(key) && node.value !== node.getAttribute("data-draft-base")) drafts.set(key, node.value);
    }
    return drafts;
  }

  function dropFieldDraft(key) {
    for (const node of root.querySelectorAll("[data-draft-key]")) {
      if (node.getAttribute("data-draft-key") === key) node.removeAttribute("data-draft-key");
    }
  }

  /** Fields that `attr` names like `node`, in page order. */
  function sameFields(node, attr) {
    const name = node.getAttribute(attr);
    return [...root.querySelectorAll(node.tagName.toLowerCase())].filter((other) => other.getAttribute(attr) === name);
  }

  /** Remember the field being edited; the returned function focuses its counterpart after the page was rebuilt. */
  function rememberEditedField() {
    if (!isUserEditing()) return () => {};
    const active = doc.activeElement;
    const attr = FIELD_NAME_ATTRIBUTES.find((name) => active.getAttribute(name));
    if (!attr) return () => {};
    const index = sameFields(active, attr).indexOf(active);
    const { selectionStart: start, selectionEnd: end } = active;
    return () => {
      const next = sameFields(active, attr)[index];
      if (!next || next.disabled) return;
      next.focus?.();
      // Number and range fields have no text selection (null) and would throw.
      if (typeof start === "number" && typeof next.setSelectionRange === "function") next.setSelectionRange(start, end);
    };
  }

  function clearPollTimer() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePoll() {
    clearPollTimer();
    if (disposed || ctx?.signal?.aborted || host?.signal?.aborted) return;
    const delay = resolvePollDelayMs(state.liveCadence, state.snapshot.status, state.snapshot.controlUi, state.media?.data ?? null);
    if (delay === null) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (disposed) return;
      if (doc.hidden || !isConnected() || isUserEditing() || state.cmdKOpen || state.confirmDialog || state.busyKeys.size > 0) {
        schedulePoll();
        return;
      }
      fetchStatus({ silent: true, background: true });
    }, delay);
    pollTimer?.unref?.();
  }

  function startElapsedTicker() {
    if (elapsedTimer) clearInterval(elapsedTimer);
    elapsedTimer = setInterval(() => {
      if (disposed || state.liveCadence === "paused" || !liveElapsedNode || !state.lastFetchedAt) return;
      const { t } = createTranslator(effectiveLang());
      liveElapsedNode.textContent = formatElapsedLabel(state.lastFetchedAt, Date.now(), t);
    }, 1000);
    elapsedTimer?.unref?.();
  }

  // The card asks for the instance only while the status carries `localInference`: without the block no extra request goes out.
  async function loadInstance() {
    if (disposed) return;
    const seq = ++instanceSeq;
    // Admins without a block also read the (local, read-only) status once, so the empty card can offer the add form and the catalog.
    if ((!state.snapshot?.status?.localInference && !computeWriteGates().canAdminAll) || typeof host?.request !== "function") {
      state.instance = null;
      return;
    }
    try {
      const res = await host.request(INSTANCE_STATUS_METHOD, {});
      if (seq !== instanceSeq) return;
      state.instance = res && typeof res === "object" && res.ok !== false && res.configured !== undefined
        ? { data: res, error: null }
        : { data: null, error: typeof res?.code === "string" ? res.code : "failed" };
    } catch {
      if (seq !== instanceSeq) return;
      state.instance = { data: null, error: "failed" };
    }
  }

  // Every connected host reads the media status (operator.read); readers see counters of a configured space only, only administrators see buttons.
  // A failed reload keeps the last data (state.media is replaced only on success).
  async function loadMedia() {
    if (disposed) return;
    const seq = ++mediaSeq;
    if (typeof host?.request !== "function") {
      state.media = null;
      return;
    }
    try {
      const res = await host.request(MEDIA_STATUS_METHOD, {});
      if (seq !== mediaSeq) return;
      state.media = res && typeof res === "object" && res.ok !== false && res.configured !== undefined
        ? { data: res, error: null }
        : { data: state.media?.data ?? null, error: typeof res?.code === "string" ? res.code : "failed" };
    } catch {
      if (seq !== mediaSeq) return;
      state.media = { data: state.media?.data ?? null, error: "failed" };
    }
  }

  /**
   * Administrator call of the media card. `options.tokenFor` ("run" or "discard-previous") asks the server for a fresh confirmation first and
   * sends it with the request; the token lives in this function only: never in state, never in the DOM, never in a toast or banner.
   */
  async function runMedia(busyKey, method, request, options = {}) {
    if (disposed) return { ok: false, code: "disposed" };
    const gates = computeWriteGates();
    const lang = effectiveLang();
    const { t } = createTranslator(lang);
    if (!MEDIA_ADMIN_METHODS.has(method) || !gates.canAdminAll || typeof host?.request !== "function") {
      pushToast(t(gates.canAdmin ? "readOnlyBanner" : "adminRequired"), "is-danger");
      return { ok: false, code: gates.canAdmin ? "denied_mode" : "denied_admin" };
    }
    state.busyKeys.add(busyKey);
    render();
    try {
      const needsToken = options?.tokenFor === "run" || options?.tokenFor === "discard-previous";
      let res;
      if (needsToken) {
        let issued = await host.request(method, { operation: "reembed", action: "token", id: request?.id, for: options.tokenFor, ...(options.tokenFor === "discard-previous" && typeof request?.scope === "string" ? { scope: request.scope } : {}) });
        if (issued?.ok === true && typeof issued.token === "string" && issued.token) {
          res = await host.request(method, { ...request, token: issued.token });
        } else {
          // A refused token request is the answer; the main request is never sent without its token.
          res = { ok: false, code: typeof issued?.code === "string" ? issued.code : "failed" };
        }
        issued = null;
      } else {
        res = await host.request(method, request);
      }
      state.busyKeys.delete(busyKey);
      const code = typeof res?.code === "string" ? res.code : "failed";
      const vars = { code, list: Array.isArray(res?.missing) ? res.missing.filter((name) => typeof name === "string").map((name) => { const label = t(`mediaLimShort_${name}`); return label !== `mediaLimShort_${name}` ? label : name; }).join(", ") : "", n: [res?.affected, res?.uniqueRows, res?.rows, res?.stranded].find((value) => Number.isFinite(value)) ?? 0 };
      const known = t(`mediaCode_${code}`, vars);
      const message = known !== `mediaCode_${code}` ? known : t(res?.ok === true ? "mediaDone" : "mediaRefused", vars);
      const summary = mediaResultSummary(res, t);
      state.mediaLast = { ok: res?.ok === true, code, text: summary ? `${message} (${summary})` : message, details: mediaResultDetails(res, t, lang) };
      // The toast is only a short sign; the result stays in the card (banner and details), not a third time here.
      // A quiet call (a read whose answer feeds a dialog, such as the switch-back preview) shows no toast.
      if (options?.quiet !== true) pushToast(t(res?.ok === true ? "mediaToastDone" : "mediaToastRefused"), res?.ok === true ? "is-ok" : "is-warn");
      await loadMedia();
      await loadInstance();
      render();
      return res;
    } catch {
      state.busyKeys.delete(busyKey);
      state.mediaLast = { ok: false, code: "failed", text: t("lblActionFailedToast") };
      pushToast(t("lblActionFailedToast"), "is-danger");
      render();
      return { ok: false, code: "failed" };
    }
  }

  /**
   * Read the status and render it. Only the poll timer (`background`) joins a request that is already running: after an
   * action or a reconnect that answer may be older than the change. An answer that a newer request overtook is dropped.
   */
  async function fetchStatus({ silent = false, background = false } = {}) {
    if (disposed) return null;
    if (typeof host?.request !== "function") {
      state.loading = false;
      state.error = "OpenClaw host request bridge is unavailable.";
      render();
      return null;
    }
    if (fetchInFlight && background) return fetchInFlight;
    const seq = ++fetchSeq;

    if (!silent && !state.snapshot.status) state.loading = true;
    state.refreshing = true;
    if (!silent) render();

    const run = (async () => {
      try {
        const res = await host.request("plur1bus.control.status", {});
        if (disposed) return null;
        if (seq !== fetchSeq) return fetchInFlight;
        state.snapshot = normalizeStatusPayload(res);
        state.telemetry = recordTelemetrySample(state.telemetry, state.snapshot);
        state.error = state.snapshot.status ? null : "Invalid PLUR1BUS control status response.";
        await loadInstance();
        await loadMedia();
        if (disposed) return null;
        if (seq !== fetchSeq) return fetchInFlight;
        state.lastFetchedAt = Date.now();
        state.loading = false;
        state.refreshing = false;
        // A poll that began before the user entered a field waits: the next poll after the edit shows the data.
        if (!background || !isUserEditing()) render();
        schedulePoll();
        return state.snapshot;
      } catch (err) {
        if (disposed) return null;
        if (seq !== fetchSeq) return fetchInFlight;
        state.loading = false;
        state.refreshing = false;
        const msg = err && typeof err.message === "string" && err.message ? err.message : "Request failed";
        if (!state.snapshot.status) {
          state.error = msg;
        } else if (!silent) {
          pushToast(msg, "is-danger");
        }
        render();
        schedulePoll();
        return null;
      } finally {
        if (fetchInFlight === run) fetchInFlight = null;
      }
    })();
    fetchInFlight = run;
    return run;
  }

  async function runAction(busyKey, action, payload = {}) {
    if (disposed) return { ok: false, code: "disposed" };
    const gates = computeWriteGates();
    const isAdminAction = isAdminControlAction(action, payload, state.snapshot?.controlUi?.settingsCatalog);
    const { t } = createTranslator(effectiveLang());

    if (isAdminAction) {
      if (!gates.canAdminAll || typeof host?.request !== "function") {
        const toastKey = !gates.connected
          ? "disconnectedBanner"
          : (!gates.canAdmin ? "adminRequired" : "readOnlyBanner");
        pushToast(t(toastKey), "is-danger");
        return { ok: false, code: !gates.canAdmin ? "denied_admin" : "denied_mode" };
      }
    } else {
      const allowed = action === "reranker.set" ? gates.canWriteReranker : gates.canWriteAll;
      if (!allowed || typeof host?.request !== "function") {
        pushToast(t("readOnlyBanner"), "is-warn");
        return { ok: false, code: "denied_mode" };
      }
    }

    const rpcMethod = isAdminAction ? CONTROL_UI_ADMIN_ACTION_METHOD : CONTROL_UI_ACTION_METHOD;
    state.busyKeys.add(busyKey);
    render();
    try {
      const res = await host.request(rpcMethod, { action, payload });
      if (disposed) return res;
      state.busyKeys.delete(busyKey);
      const ok = res?.ok === true;
      const message = localizeRpcResult(res, effectiveLang());
      pushToast(message, ok ? "is-ok" : "is-warn");
      if (ok) {
        dropFieldDraft(busyKey);
        // Clear draft reminder fields when switch succeeded so refreshed values lead.
        if (action === "reminderDecision.switch") {
          state.remMode = undefined;
          state.remModel = undefined;
          state.remThreads = undefined;
        }
        // The same for the reranker: a model or address meant for this switch must not ride along with the next one.
        if (action === "reranker.set") Object.assign(state, { rerankerBaseUrl: "", rerankerProtocol: "", rerankerModel: "" });
        await fetchStatus({ silent: true });
      } else {
        if (action.startsWith("instance.")) await loadInstance();
        render();
      }
      return res;
    } catch (err) {
      if (disposed) return { ok: false, code: "disposed" };
      state.busyKeys.delete(busyKey);
      const msg = err && typeof err.message === "string" && err.message ? err.message : createTranslator(effectiveLang()).t("lblActionFailedToast");
      pushToast(msg, "is-danger");
      render();
      return { ok: false, code: "failed", message: msg };
    }
  }

  /** 7.27.0 (S-5): "do not show again" for the skill-default banner. Needs a connected session with write scope, not a write mode. */
  async function dismissSkillNotice() {
    if (disposed) return { ok: false, code: "disposed" };
    const gates = computeWriteGates();
    const { t } = createTranslator(effectiveLang());
    if (!gates.connected || !gates.canWrite || typeof host?.request !== "function") {
      pushToast(t("readOnlyBanner"), "is-warn");
      return { ok: false, code: "denied_mode" };
    }
    const busyKey = "skilldefault:dismiss";
    state.busyKeys.add(busyKey);
    render();
    try {
      const res = await host.request(CONTROL_UI_SKILL_NOTICE_METHOD, {});
      if (disposed) return res;
      state.busyKeys.delete(busyKey);
      pushToast(localizeRpcResult(res, effectiveLang()), res?.ok === true ? "is-ok" : "is-warn");
      if (res?.ok === true) await fetchStatus({ silent: true });
      else render();
      return res;
    } catch (err) {
      if (disposed) return { ok: false, code: "disposed" };
      state.busyKeys.delete(busyKey);
      pushToast(err && typeof err.message === "string" && err.message ? err.message : t("lblActionFailedToast"), "is-danger");
      render();
      return { ok: false, code: "failed" };
    }
  }

  function confirmAction({ title, body, danger = false, onConfirm }) {
    state.confirmDialog = { title, body, danger, onConfirm };
    renderOverlaysOnly();
  }

  function copyText(text, buttonEl) {
    const lang = effectiveLang();
    const { t } = createTranslator(lang);
    const showCopied = () => {
      if (buttonEl) {
        buttonEl.textContent = t("obsCopied");
        setTimeout(() => {
          if (!disposed && buttonEl.isConnected) buttonEl.textContent = t("obsCopy");
        }, 1800);
      }
      pushToast(t("obsCopied"), "is-ok");
    };
    if (win?.navigator?.clipboard?.writeText) {
      win.navigator.clipboard.writeText(text).then(showCopied).catch(() => pushToast(t("lblClipboardUnavailable"), "is-warn"));
    } else {
      pushToast(t("lblClipboardUnavailable"), "is-warn");
    }
  }

  function navigateTab(tabId, opts = {}) {
    if (!VIEW_IDS.includes(tabId)) return;
    state.tab = tabId;
    // A jump to certain cards starts from the full list: a filter left from an earlier visit would hide them.
    if (tabId === "features" && ["q", "cat", "filter"].some((key) => typeof opts[key] === "string")) {
      state.featureQuery = opts.q ?? "";
      state.featureCategory = opts.cat ?? "all";
      state.featureFilter = opts.filter ?? "all";
    }
    if (typeof opts.agent === "string") state.selectedAgent = opts.agent;
    if (typeof opts.skillsTab === "string") state.skillsTab = opts.skillsTab;
    if (typeof opts.skillsQuery === "string") state.skillsQuery = opts.skillsQuery;
    syncUrl();
    render();
  }

  function setState(patch, opts = {}) {
    Object.assign(state, patch);
    if (opts.syncUrl) syncUrl();
    if (opts.silent) return;
    render({ preserveFocusKey: opts.preserveFocusKey || null });
  }

  // Dedicated overlay & toast containers to avoid unnecessary workspace re-renders
  let toastContainer = null;
  let overlayContainer = null;

  function renderToastsOnly() {
    if (!toastContainer) return;
    toastContainer.textContent = "";
    const lang = effectiveLang();
    const { t } = createTranslator(lang);
    for (const toast of state.toasts) {
      toastContainer.appendChild(el(doc, "div", {
        className: `pb-toast ${toast.tone}`,
        role: "status",
      },
        el(doc, "span", { text: toast.text }),
        el(doc, "button", {
          type: "button",
          className: "pb-btn pb-btn-sm pb-btn-ghost",
          "aria-label": t("close"),
          text: "×",
          onClick: () => dismissToast(toast.id),
        }),
      ));
    }
  }

  function applyPaletteTarget(target) {
    state.cmdKOpen = false;
    state.cmdKQuery = "";
    state.cmdKIndex = 0;
    if (target.openDrawer) state.openDrawers.add(target.openDrawer);
    if (target.tab) state.tab = target.tab;
    if (target.featureQuery !== undefined) state.featureQuery = target.featureQuery;
    if (target.featureCategory !== undefined) state.featureCategory = target.featureCategory;
    if (target.tab === "features" && target.featureQuery !== undefined) state.featureFilter = "all";
    if (target.selectedAgent !== undefined) state.selectedAgent = target.selectedAgent;
    if (target.skillsTab !== undefined) state.skillsTab = target.skillsTab;
    if (target.skillsQuery !== undefined) state.skillsQuery = target.skillsQuery;
    syncUrl();
    render();
    if (target.focusSettingId) {
      const targetRow = root.querySelector(`[data-setting-id="${target.focusSettingId.replace(/"/g, '\\"')}"]`);
      targetRow?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    }
  }

  function renderOverlaysOnly() {
    if (!overlayContainer) return;
    overlayContainer.textContent = "";
    const lang = effectiveLang();
    const { t } = createTranslator(lang);

    if (state.confirmDialog) {
      const dlg = state.confirmDialog;
      const closeModal = () => {
        state.confirmDialog = null;
        renderOverlaysOnly();
      };
      const confirmBtn = el(doc, "button", {
        type: "button",
        className: `pb-btn ${dlg.danger ? "pb-btn-danger" : "pb-btn-primary"}`,
        text: t("confirm"),
        onClick: () => {
          const fn = dlg.onConfirm;
          closeModal();
          if (typeof fn === "function") fn();
        },
      });
      const backdrop = el(doc, "div", {
        className: "pb-backdrop",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": dlg.title,
        onClick: (e) => { if (e.target === backdrop) closeModal(); },
      },
        el(doc, "div", { className: "pb-modal" },
          el(doc, "h3", { className: "pb-panel-title", text: dlg.title }),
          renderConfirmBody(doc, dlg.body),
          el(doc, "div", { className: "pb-row", style: { justifyContent: "flex-end", marginTop: "6px" } },
            el(doc, "button", { type: "button", className: "pb-btn", text: t("cancel"), onClick: closeModal }),
            confirmBtn,
          ),
        ),
      );
      overlayContainer.appendChild(backdrop);
      confirmBtn.focus?.();
      return;
    }

    if (state.cmdKOpen) {
      const allItems = buildCommandPaletteItems({
        status: state.snapshot.status,
        featureCards: state.snapshot.featureCards,
        allSettings: state.snapshot.allSettings,
        t,
        lang,
      });

      const resultsEl = el(doc, "div", { className: "pb-cmdk-results", role: "listbox" });
      let currentFiltered = [];

      const renderList = () => {
        resultsEl.textContent = "";
        const needle = state.cmdKQuery.trim().toLowerCase();
        currentFiltered = allItems.filter((it) => !needle || it.search.includes(needle)).slice(0, 30);
        if (state.cmdKIndex >= currentFiltered.length) state.cmdKIndex = 0;

        if (!currentFiltered.length) {
          resultsEl.appendChild(el(doc, "div", { className: "pb-empty", text: t("cmdKNoResults") }));
          return;
        }
        currentFiltered.forEach((item, idx) => {
          const active = idx === state.cmdKIndex;
          const btn = el(doc, "button", {
            type: "button",
            role: "option",
            "aria-selected": active ? "true" : "false",
            className: `pb-cmdk-item${active ? " is-active" : ""}`,
            onClick: () => applyPaletteTarget(item.target),
          },
            el(doc, "span", null,
              el(doc, "div", { style: { fontWeight: "600" }, text: item.title }),
              item.subtitle ? el(doc, "div", { className: "pb-muted", text: item.subtitle }) : null,
            ),
            el(doc, "span", { className: "pb-nav-pill", text: item.group }),
          );
          resultsEl.appendChild(btn);
        });
      };

      const searchInput = el(doc, "input", {
        type: "search",
        className: "pb-input",
        placeholder: t("cmdKPlaceholder"),
        value: state.cmdKQuery,
        "aria-label": t("cmdKTitle"),
        onInput: (e) => {
          state.cmdKQuery = e.target.value;
          state.cmdKIndex = 0;
          renderList();
        },
        onKeydown: (e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            state.cmdKOpen = false;
            renderOverlaysOnly();
          } else if (e.key === "ArrowDown" && currentFiltered.length) {
            e.preventDefault();
            state.cmdKIndex = (state.cmdKIndex + 1) % currentFiltered.length;
            renderList();
          } else if (e.key === "ArrowUp" && currentFiltered.length) {
            e.preventDefault();
            state.cmdKIndex = (state.cmdKIndex - 1 + currentFiltered.length) % currentFiltered.length;
            renderList();
          } else if (e.key === "Enter" && currentFiltered[state.cmdKIndex]) {
            e.preventDefault();
            applyPaletteTarget(currentFiltered[state.cmdKIndex].target);
          }
        },
      });

      renderList();
      const backdrop = el(doc, "div", {
        className: "pb-backdrop",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": t("cmdKTitle"),
        onClick: (e) => {
          if (e.target === backdrop) {
            state.cmdKOpen = false;
            renderOverlaysOnly();
          }
        },
      },
        el(doc, "div", { className: "pb-modal" },
          el(doc, "div", { className: "pb-banner-row" },
            el(doc, "strong", { text: t("cmdKTitle") }),
            el(doc, "button", {
              type: "button",
              className: "pb-btn pb-btn-sm pb-btn-ghost",
              text: "Esc",
              onClick: () => { state.cmdKOpen = false; renderOverlaysOnly(); },
            }),
          ),
          searchInput,
          resultsEl,
        ),
      );
      overlayContainer.appendChild(backdrop);
      searchInput.focus?.();
    }
  }

  function renderBanners(t, lang, nowMs, gates, hostUrls) {
    const banners = [];
    if (!gates.connected) {
      banners.push(el(doc, "div", { className: "pb-banner is-danger", role: "alert", text: t("disconnectedBanner") }));
    } else if (gates.writeMode === "off") {
      banners.push(el(doc, "div", { className: "pb-banner is-info" },
        el(doc, "div", { className: "pb-banner-row" },
          el(doc, "span", { text: t("readOnlyBanner") }),
          el(doc, "a", { className: "pb-btn pb-btn-sm", href: hostUrls.config, text: t("openConfig") }),
        ),
      ));
    } else if (!gates.canWrite) {
      banners.push(el(doc, "div", { className: "pb-banner is-warn", text: t("noWriteScopeBanner") }));
    } else if (gates.writeMode === "reranker") {
      banners.push(el(doc, "div", { className: "pb-banner is-info" },
        el(doc, "div", { className: "pb-banner-row" },
          el(doc, "span", { text: t("rerankerOnlyBanner") }),
          el(doc, "a", { className: "pb-btn pb-btn-sm", href: hostUrls.config, text: t("openConfig") }),
        ),
      ));
    }

    // Sticky Pending-Reload diff bar
    const { pendingIds, pendingStatus, pendingSavedAt } = state.snapshot;
    if (pendingIds.length > 0) {
      const stale = pendingSavedAt !== null && (nowMs - pendingSavedAt) > RELOAD_STALE_MS;
      const age = pendingSavedAt !== null ? formatRelativeAge(pendingSavedAt, nowMs, lang) : "—";
      const heading = pendingIds.length === 1
        ? t("pendingSingle")
        : t("pendingPlural", { n: pendingIds.length });
      const detail = stale ? t("pendingStale", { age }) : t("pendingFresh", { age });
      banners.push(el(doc, "div", {
        className: `pb-banner ${stale ? "is-danger" : "is-warn"}`,
        "data-pending-bar": "true",
      },
        el(doc, "div", { className: "pb-banner-row" },
          el(doc, "div", null,
            el(doc, "div", { className: "pb-title-with-help" },
              el(doc, "strong", { text: heading }),
              renderHelpTip(doc, { label: heading, body: t("helpPendingBar"), effect: t("effectReload"), t }),
            ),
            el(doc, "div", { className: "pb-muted", text: detail }),
          ),
          el(doc, "button", {
            type: "button",
            className: "pb-btn pb-btn-sm",
            text: state.pendingExpanded ? t("pendingHideDiff") : t("pendingShowDiff", { n: pendingIds.length }),
            onClick: () => setState({ pendingExpanded: !state.pendingExpanded }),
          }),
        ),
        state.pendingExpanded
          ? el(doc, "ul", { className: "pb-pending-list" },
              pendingIds.map((id) => el(doc, "li", null, el(doc, "code", { text: id }))),
            )
          : null,
      ));
    } else if (pendingStatus === "unreadable" || pendingStatus === "missing") {
      banners.push(el(doc, "div", {
        className: "pb-banner is-warn", "data-pending-status": pendingStatus,
        text: t(pendingStatus === "missing" ? "pendingMissing" : "pendingUnreadable"),
      }));
    }

    return banners;
  }

  function render({ preserveFocusKey = null } = {}) {
    if (disposed) return;

    // Preserve scroll and active input caret across full re-renders
    const fieldDrafts = collectFieldDrafts();
    const restoreEditedField = preserveFocusKey ? null : rememberEditedField();
    const prevScrollY = typeof win?.scrollY === "number" ? win.scrollY : 0;
    const prevContainerTop = typeof container.scrollTop === "number" ? container.scrollTop : 0;
    let focusSelection = null;
    if (preserveFocusKey) {
      const cur = root.querySelector(`[data-focus-key="${preserveFocusKey}"]`);
      if (cur && typeof cur.selectionStart === "number") {
        focusSelection = { start: cur.selectionStart, end: cur.selectionEnd };
      }
    }

    const lang = effectiveLang();
    const { t } = createTranslator(lang);
    const nowMs = Date.now();
    const gates = computeWriteGates();
    const hostUrls = resolveHostUrls(host);
    const snap = state.snapshot;
    const status = snap.status;
    const liveActive = isLiveActivityActive(status, snap.controlUi, state.media?.data ?? null);
    const pendingSkillsCount = Number(status?.skillWorkshop?.counts?.pending) || 0;

    // Left Sidebar
    const sidebar = el(doc, "aside", { className: "pb-sidebar", "aria-label": t("ariaNavigation") },
      el(doc, "div", { className: "pb-brand" },
        el(doc, "h1", { className: "pb-brand-title" },
          el(doc, "span", { className: "pb-brand-dot", "aria-hidden": "true" }),
          t("appTitle"),
        ),
        renderBadge(doc, status?.memoryHealth?.status || (state.loading ? "running" : "unavailable"), lang),
      ),
      el(doc, "nav", { className: "pb-nav", role: "tablist", "aria-label": t("ariaViews") },
        NAV_ITEMS.map((item) => {
          const active = state.tab === item.id;
          let pill = null;
          if (item.id === "skills" && pendingSkillsCount > 0) {
            pill = el(doc, "span", { className: "pb-nav-pill is-warn", text: String(pendingSkillsCount) });
          } else if (item.id === "features" && snap.pendingIds.length > 0) {
            pill = el(doc, "span", { className: "pb-nav-pill is-warn", text: String(snap.pendingIds.length) });
          } else if (item.id === "overview" && status?.memoryHealth?.cards?.byAgent?.length) {
            pill = el(doc, "span", { className: "pb-nav-pill", text: String(status.memoryHealth.cards.byAgent.length) });
          }
          return el(doc, "button", {
            type: "button",
            role: "tab",
            "aria-selected": active ? "true" : "false",
            "data-nav-tab": item.id,
            className: `pb-nav-btn${active ? " is-active" : ""}`,
            onClick: () => navigateTab(item.id),
          },
            el(doc, "span", { className: "pb-nav-label", text: t(item.labelKey) }),
            pill,
          );
        }),
      ),
      el(doc, "div", { className: "pb-sidebar-footer" },
        el(doc, "div", { className: "pb-host-links" },
          el(doc, "a", { className: "pb-host-link", href: hostUrls.config, text: t("openConfig") }),
          el(doc, "a", { className: "pb-host-link", href: hostUrls.secrets, text: t("openSecrets") }),
        ),
        el(doc, "div", { className: "pb-muted", style: { fontSize: "11.5px" }, text: t("lblModePrefix", { mode: gates.writeMode }) }),
      ),
    );

    // Topbar with Live Auto-Reload Control Bar
    const activeNav = NAV_ITEMS.find((n) => n.id === state.tab) || NAV_ITEMS[0];
    const dotClass = state.refreshing
      ? "pb-live-dot is-fetching"
      : (state.liveCadence === "paused" || !gates.connected)
        ? "pb-live-dot is-paused"
        : "pb-live-dot";
    const cadenceOptions = [
      ["auto", t("liveAuto")],
      ["3000", t("live3s")],
      ["10000", t("live10s")],
      ["30000", t("live30s")],
      ["paused", t("livePaused")],
    ];
    const cadenceSelect = el(doc, "select", {
      className: "pb-live-select",
      "data-live-cadence": "true",
      "aria-label": t("liveCadenceLabel"),
      onChange: (e) => {
        const nextVal = LIVE_CADENCE_OPTIONS.includes(e.target.value) ? e.target.value : "auto";
        state.liveCadence = nextVal;
        saveCadence(win, nextVal);
        schedulePoll();
        render();
      },
    }, cadenceOptions.map(([val, label]) => el(doc, "option", {
      value: val,
      selected: state.liveCadence === val,
      text: label,
    })));
    liveElapsedNode = el(doc, "span", {
      className: "pb-live-elapsed",
      "data-live-elapsed": "true",
      text: state.liveCadence === "paused"
        ? t("liveStatusPaused")
        : formatElapsedLabel(state.lastFetchedAt, nowMs, t),
    });
    const liveBar = el(doc, "div", { className: "pb-live-bar", "data-live-bar": "true" },
      el(doc, "span", { className: dotClass, "aria-hidden": "true" }),
      cadenceSelect,
      liveElapsedNode,
      renderHelpTip(doc, { label: t("liveCadenceLabel"), body: t("helpLiveBar"), effect: t("effectReadOnly"), align: "right", t }),
    );

    const topbar = el(doc, "header", { className: "pb-topbar" },
      el(doc, "div", { className: "pb-topbar-left" },
        el(doc, "h2", { className: "pb-page-title", text: t(activeNav.labelKey) }),
        liveActive ? renderBadge(doc, "running", lang, t("liveStatusLive")) : null,
      ),
      el(doc, "div", { className: "pb-topbar-right" },
        liveBar,
        el(doc, "button", {
          type: "button",
          className: "pb-cmdk-trigger",
          "data-cmdk-open": "true",
          onClick: () => {
            state.cmdKOpen = true;
            state.cmdKQuery = "";
            state.cmdKIndex = 0;
            renderOverlaysOnly();
          },
        },
          el(doc, "span", { text: t("cmdKHint") }),
          el(doc, "kbd", { text: "⌘K" }),
        ),
        el(doc, "div", { className: "pb-segmented", role: "group", "aria-label": t("ariaLanguage") },
          ["en", "de"].map((code) => el(doc, "button", {
            type: "button",
            className: `pb-seg-btn${lang === code ? " is-active" : ""}`,
            "data-lang-btn": code,
            text: code.toUpperCase(),
            onClick: () => setState({ langOverride: code }),
          })),
        ),
        el(doc, "button", {
          type: "button",
          className: "pb-btn pb-btn-sm",
          disabled: state.refreshing,
          text: state.refreshing ? t("refreshing") : t("refresh"),
          onClick: () => fetchStatus({ silent: false }),
        }),
      ),
    );

    // Active View Body
    let viewNode;
    if (state.loading && !status) {
      viewNode = el(doc, "div", { className: "pb-empty", role: "status", text: t("loading") });
    } else if (state.error && !status) {
      viewNode = el(doc, "section", { className: "pb-panel" },
        el(doc, "h3", { className: "pb-panel-title", text: t("loadFailedTitle") }),
        el(doc, "p", { className: "pb-panel-desc", text: `${t("loadFailedHint")} (${state.error})` }),
        el(doc, "div", { className: "pb-row" },
          el(doc, "button", {
            type: "button",
            className: "pb-btn pb-btn-primary",
            text: t("retry"),
            onClick: () => fetchStatus({ silent: false }),
          }),
        ),
      );
    } else {
      const viewCtx = {
        status: status || {},
        controlUi: snap.controlUi,
        featureCards: snap.featureCards,
        settingsByCard: snap.settingsByCard,
        pendingIds: snap.pendingIds,
        pendingStatus: snap.pendingStatus,
        pendingSet: snap.pendingSet,
        state,
        setState,
        t,
        lang,
        nowMs,
        hostUrls,
        canWriteAll: gates.canWriteAll,
        canWriteReranker: gates.canWriteReranker,
        canAdmin: gates.canAdmin,
        canAdminAll: gates.canAdminAll,
        canDismissNotice: gates.connected && gates.canWrite,
        dismissSkillNotice,
        busyKeys: state.busyKeys,
        fieldDraft: (key) => fieldDrafts.get(key),
        telemetry: state.telemetry,
        runAction,
        runMedia,
        confirmAction,
        navigateTab,
        copyText,
      };
      if (state.tab === "features") viewNode = renderFeaturesView(doc, viewCtx);
      else if (state.tab === "models") viewNode = renderModelsView(doc, viewCtx);
      else if (state.tab === "skills") viewNode = renderSkillsView(doc, viewCtx);
      else if (state.tab === "embeddings") viewNode = renderEmbeddingsView(doc, viewCtx);
      else if (state.tab === "reminders") viewNode = renderRemindersView(doc, viewCtx);
      else if (state.tab === "workspaces") viewNode = renderWorkspacesView(doc, viewCtx);
      else viewNode = renderOverviewView(doc, viewCtx);
    }

    const content = el(doc, "main", { className: "pb-content" },
      ...renderBanners(t, lang, nowMs, gates, hostUrls),
      viewNode,
    );

    const shell = el(doc, "div", { className: "pb-shell" },
      sidebar,
      el(doc, "div", { className: "pb-main" }, topbar, content),
    );

    overlayContainer = el(doc, "div", { "data-pb-overlays": "true" });
    toastContainer = el(doc, "div", { className: "pb-toasts", "aria-live": "polite" });

    root.textContent = "";
    root.appendChild(shell);
    root.appendChild(overlayContainer);
    root.appendChild(toastContainer);

    renderOverlaysOnly();
    renderToastsOnly();

    // Restore focus / scroll seamlessly
    if (preserveFocusKey) {
      const nextInput = root.querySelector(`[data-focus-key="${preserveFocusKey}"]`);
      if (nextInput) {
        nextInput.focus?.();
        if (focusSelection && typeof nextInput.setSelectionRange === "function") {
          try { nextInput.setSelectionRange(focusSelection.start, focusSelection.end); } catch {}
        }
      }
    } else {
      restoreEditedField();
    }
    if (prevContainerTop > 0 && typeof container.scrollTop === "number") {
      container.scrollTop = prevContainerTop;
    } else if (prevScrollY > 0 && typeof win?.scrollTo === "function") {
      win.scrollTo(0, prevScrollY);
    }
  }

  // Global keyboard shortcuts (Cmd/Ctrl+K & Escape)
  const onKeyDown = (event) => {
    if (disposed) return;
    const key = typeof event.key === "string" ? event.key.toLowerCase() : "";
    if ((event.metaKey || event.ctrlKey) && key === "k") {
      event.preventDefault();
      state.confirmDialog = null;
      state.cmdKOpen = !state.cmdKOpen;
      state.cmdKQuery = "";
      state.cmdKIndex = 0;
      renderOverlaysOnly();
    } else if (key === "escape" && (state.cmdKOpen || state.confirmDialog)) {
      event.preventDefault();
      state.cmdKOpen = false;
      state.confirmDialog = null;
      renderOverlaysOnly();
    }
  };
  doc.addEventListener("keydown", onKeyDown);

  // Subscribe to OpenClaw host connection state if supported
  if (typeof host?.subscribe === "function") {
    try {
      const maybeUnsub = host.subscribe("connection", () => {
        if (disposed) return;
        if (isConnected()) fetchStatus({ silent: true });
        else render();
      });
      if (typeof maybeUnsub === "function") unsubscribeHost = maybeUnsub;
    } catch {
      // Optional host subscription
    }
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearPollTimer();
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
    for (const timer of toastTimers.values()) clearTimeout(timer);
    toastTimers.clear();
    doc.removeEventListener("keydown", onKeyDown);
    if (typeof unsubscribeHost === "function") {
      try { unsubscribeHost(); } catch {}
      unsubscribeHost = null;
    }
    releaseStyles();
    root.remove();
  };

  if (ctx?.signal && typeof ctx.signal.addEventListener === "function") {
    if (ctx.signal.aborted) {
      dispose();
      return { update() {}, focus() {}, dispose() {} };
    }
    ctx.signal.addEventListener("abort", dispose, { once: true });
  }
  if (host?.signal && typeof host.signal.addEventListener === "function") {
    if (host.signal.aborted) {
      dispose();
      return { update() {}, focus() {}, dispose() {} };
    }
    host.signal.addEventListener("abort", dispose, { once: true });
  }

  render();
  startElapsedTicker();
  fetchStatus({ silent: false });

  return {
    update(nextContext) {
      if (disposed) return;
      ctx = nextContext || ctx;
      if (ctx?.host) host = ctx.host;
      const nextTab = ctx?.props?.tab;
      const nextAgent = ctx?.props?.agent;
      let changed = false;
      if (typeof nextTab === "string" && VIEW_IDS.includes(nextTab) && nextTab !== state.tab) {
        state.tab = nextTab;
        changed = true;
      }
      if (typeof nextAgent === "string" && nextAgent && nextAgent !== state.selectedAgent) {
        state.selectedAgent = nextAgent;
        changed = true;
      }
      if (changed) render();
    },
    focus() {
      if (!disposed) root.focus?.();
    },
    dispose,
  };
}
