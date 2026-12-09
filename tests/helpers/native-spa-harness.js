// Shared harness for the native Control UI SPA tests: a zero-dependency fake
// DOM, a rich status payload and a mock host. Extracted from
// webui-redesign-native-spa.test.js so further SPA tests can reuse it.
import { CAPTURE_CHUNKING_CHOICES, EMBEDDING_PREPARATION_CATALOG, RERANKER_CHOICES } from "../../lib/setup/control-ui-write.js";
import { DASHBOARD_SETTINGS, describeDashboardSettingsCatalog } from "../../lib/dashboard-settings.js";
import { FEATURE_CARD_DEFINITIONS } from "../../lib/control-plane-projection.js";
import { GATEWAY_LOG_SIGNALS } from "../../lib/health-watch.js";



/* --------------------------------------------------------------------------
 * Minimal zero-dependency fake DOM for Node testing of Light DOM SPA
 * -------------------------------------------------------------------------- */
class FakeTextNode {
  constructor(text, ownerDocument) {
    this.nodeType = 3;
    this.textContent = String(text);
    this.parentNode = null;
    this.ownerDocument = ownerDocument;
  }
  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
  }
}

class FakeClassList {
  constructor(el) {
    this._el = el;
  }
  _set() {
    return new Set(String(this._el._className || "").split(/\s+/).filter(Boolean));
  }
  add(...names) {
    const s = this._set();
    for (const n of names) if (n) s.add(n);
    this._el._className = [...s].join(" ");
  }
  remove(...names) {
    const s = this._set();
    for (const n of names) s.delete(n);
    this._el._className = [...s].join(" ");
  }
  contains(name) {
    return this._set().has(name);
  }
  toggle(name, force) {
    const has = this.contains(name);
    const next = force === undefined ? !has : Boolean(force);
    if (next) this.add(name);
    else this.remove(name);
    return next;
  }
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this._listeners = new Map();
    this._className = "";
    this.classList = new FakeClassList(this);
    this.style = {};
    this.dataset = {};
    this.disabled = false;
    this.checked = false;
    this.open = false;
    this.selected = false;
    this.value = "";
    this.scrollTop = 0;
  }

  get id() { return this._attrs.get("id") || ""; }
  set id(v) { this._attrs.set("id", String(v)); }

  get className() { return this._className; }
  set className(v) { this._className = String(v || ""); }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument.head || cur === this.ownerDocument.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== null && v !== undefined && String(v) !== "") {
      this.appendChild(new FakeTextNode(String(v), this.ownerDocument));
    }
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    if (this.tagName === "SELECT" && child.tagName === "OPTION" && child.selected) {
      this.value = child.value;
    }
    return child;
  }

  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  setAttribute(name, value) {
    const key = String(name);
    const str = String(value);
    this._attrs.set(key, str);
    if (key === "class") this._className = str;
    if (key === "value") this.value = str;
  }

  getAttribute(name) {
    const key = String(name);
    if (key === "class") return this._className;
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  removeAttribute(name) {
    this._attrs.delete(String(name));
  }

  addEventListener(type, fn) {
    const key = String(type).toLowerCase();
    if (!this._listeners.has(key)) this._listeners.set(key, new Set());
    this._listeners.get(key).add(fn);
  }

  removeEventListener(type, fn) {
    const set = this._listeners.get(String(type).toLowerCase());
    if (set) set.delete(fn);
  }

  dispatchEvent(event) {
    const ev = {
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      target: this,
      currentTarget: this,
      ...event,
    };
    const set = this._listeners.get(String(ev.type || "").toLowerCase());
    if (set) {
      for (const fn of [...set]) fn(ev);
    }
    return !ev.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    if (this.tagName === "INPUT" && this.getAttribute("type") === "checkbox") {
      this.checked = !this.checked;
      this.dispatchEvent({ type: "change" });
      return;
    }
    this.dispatchEvent({ type: "click" });
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  scrollIntoView() {}

  _matchesSimple(selector) {
    const s = selector.trim();
    if (!s) return false;
    // Attribute selector `[attr="val"]` or `[attr]`
    const attrEq = s.match(/^([a-z0-9_-]*)?\[([a-z0-9_-]+)="([^"]*)"\]$/i);
    if (attrEq) {
      const [, tag, attr, val] = attrEq;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      return this.getAttribute(attr) === val;
    }
    const attrOnly = s.match(/^([a-z0-9_-]*)?\[([a-z0-9_-]+)\]$/i);
    if (attrOnly) {
      const [, tag, attr] = attrOnly;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      return this._attrs.has(attr);
    }
    if (s.startsWith("#")) return this.id === s.slice(1);
    if (s.startsWith(".")) return this.classList.contains(s.slice(1));
    if (s.includes(".")) {
      const [tag, ...classes] = s.split(".");
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      return classes.every((c) => this.classList.contains(c));
    }
    return this.tagName === s.toUpperCase();
  }

  querySelectorAll(selector) {
    const parts = selector.split(",").map((p) => p.trim()).filter(Boolean);
    const results = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue;
        if (parts.some((p) => child._matchesSimple(p))) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

export function createFakeDom() {
  const docListeners = new Map();
  const storageMap = new Map();
  const doc = {
    hidden: false,
    activeElement: null,
    defaultView: null,
    createElement(tag) { return new FakeElement(tag, doc); },
    createElementNS(ns, tag) {
      const el = new FakeElement(tag, doc);
      el.namespaceURI = ns;
      return el;
    },
    createTextNode(text) { return new FakeTextNode(text, doc); },
    addEventListener(type, fn) {
      const key = String(type).toLowerCase();
      if (!docListeners.has(key)) docListeners.set(key, new Set());
      docListeners.get(key).add(fn);
    },
    removeEventListener(type, fn) {
      const set = docListeners.get(String(type).toLowerCase());
      if (set) set.delete(fn);
    },
    dispatchEvent(event) {
      const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
      const set = docListeners.get(String(ev.type || "").toLowerCase());
      if (set) for (const fn of [...set]) fn(ev);
      return !ev.defaultPrevented;
    },
    getElementById(id) {
      return doc.documentElement.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return doc.documentElement.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.documentElement.querySelectorAll(sel);
    },
  };
  doc.documentElement = new FakeElement("html", doc);
  doc.head = new FakeElement("head", doc);
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  const win = {
    innerWidth: 1440,
    scrollY: 0,
    scrollTo(_x, y) { this.scrollY = y; },
    sessionStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => { storageMap.set(String(k), String(v)); },
      removeItem: (k) => { storageMap.delete(String(k)); },
    },
    navigator: { language: "en-US", clipboard: { writeText: async () => {} } },
    document: doc,
  };
  doc.defaultView = win;
  return { doc, win };
}

export function buildRichMockPayload({
  writeMode = "all",
  language = "en",
  pendingIds = ["reranker", "chat:main", "embedding.profile"],
  reembeddingConfirmed = true,
  migration = null,
  compaction = null,
  includeControlUi = true,
} = {}) {
  const modelsCatalog = [
    { id: "anthropic/claude-sonnet-4-6", provider: "anthropic", catalogName: "Claude Sonnet 4.6", alias: "sonnet" },
    { id: "openai/gpt-5.4", provider: "openai", catalogName: "GPT-5.4", alias: "gpt5" },
    { id: "google/gemini-3.1-pro", provider: "google", catalogName: "Gemini 3.1 Pro", alias: "gemini" },
    ...Array.from({ length: 85 }, (_, i) => ({
      id: `provider-${i % 5}/model-${i + 1}`,
      provider: `provider-${i % 5}`,
      catalogName: `Catalog Model ${i + 1}`,
      alias: `m${i + 1}`,
    })),
  ];

  const status = {
    schemaVersion: 2,
    language,
    features: {
      autoCapture: { configured: true, effective: true, reason: null },
      autoRecall: { configured: true, effective: true, reason: null },
      reranker: { configured: true, effective: true, reason: null },
      decisionTrace: { configured: false, effective: false, reason: null },
      semanticCompression: { configured: false, effective: false, reason: null },
    },
    featureCards: [
      { id: "capture", category: "core", label: "Capture", configured: true, effective: true, reason: null, dependencies: ["conversation_access"], purpose: "Stores each finished turn." },
      { id: "recall", category: "recall", label: "Recall", configured: true, effective: true, reason: null, dependencies: [], purpose: "Injects relevant memories." },
      { id: "reranker", category: "recall", label: "Reranker", configured: true, effective: true, reason: null, dependencies: ["reranker_runtime"], purpose: "Re-orders candidates." },
      { id: "decision-trace", category: "recall", label: "Decision Trace", configured: false, effective: false, reason: null, dependencies: [], purpose: "Records why a memory was recalled." },
      { id: "reminders", category: "core", label: "Reminders", configured: true, effective: true, reason: null, dependencies: [], purpose: "Controls reminder delivery." },
      { id: "runtime", category: "runtime", label: "Runtime & Caches", configured: true, effective: true, reason: null, dependencies: [], purpose: "Runtime limits and caches." },
    ],
    settings: {
      byCard: {
        capture: [
          { id: "feature.autoCapture", label: "Auto Capture", type: "boolean", tier: "primary", value: true, hint: "Store finished turns." },
          { id: "capture.maxLength", label: "Max capture length", type: "number", tier: "advanced", value: 4000, min: 500, max: 50000, integer: true, unit: "chars" },
        ],
        recall: [
          { id: "feature.autoRecall", label: "Auto Recall", type: "boolean", tier: "primary", value: true },
          { id: "recall.lexicalArm.mode", label: "Lexical arm mode", type: "enum", tier: "primary", value: "on", values: ["off", "shadow", "on"] },
          { id: "recall.supersession.mode", label: "Supersession mode", type: "enum", tier: "primary", value: "on", values: ["off", "shadow", "on"] },
          { id: "recall.maxResults", label: "Max results", type: "number", tier: "advanced", range: true, value: 8, min: 1, max: 30, integer: true, unit: "cards" },
        ],
        "decision-trace": [
          { id: "feature.decisionTrace", label: "Decision Trace", type: "boolean", tier: "primary", value: false },
        ],
        reminders: [
          { id: "reminders.autoExtract", label: "Auto extract reminders", type: "boolean", tier: "primary", value: true },
        ],
        "llm-tasks": [
          { id: "llmRouter.defaultModel", label: "Default model for all agents", type: "model", tier: "primary", value: "openai/gpt-5.4" },
        ],
      },
    },
    captureChunking: { mode: "beides", jevKey: true, jevKeySource: "config" },
    supersessionRecall: {
      byAgent: [{ agentId: "main", recalls: 12, avgMs: 42.3, maxMs: 95, timeouts: 0, timeoutRate: 0, marked: 3, plannedMarked: 3, inserted: 1, plannedInserted: 1 }],
      total: { recalls: 12, avgMs: 42.3, maxMs: 95, timeouts: 0, timeoutRate: 0, marked: 3, plannedMarked: 3, inserted: 1, plannedInserted: 1 },
    },
    pending: { status: "ok", ids: pendingIds, count: pendingIds.length, savedAt: Date.now() - 10_000 },
    providers: {
      embedding: { provider: "local-transformers", model: "jinaai/jina-embeddings-v5-text-nano-retrieval", dimensions: 768, fingerprint: "embedding:v1:sha256:abc" },
      reranker: { provider: "local-transformers", model: "Xenova/bge-reranker-base" },
    },
    embeddingDimensionProfiles: [
      { id: "jina-v5", provider: "local-transformers", model: "jinaai/jina-embeddings-v5-text-nano-retrieval", mode: "selectable", presets: [32, 64, 128, 256, 512, 768], license: "CC-BY-NC-4.0", current: true },
      { id: "gemma-2", provider: "local-transformers", model: "google/embeddinggemma-2", mode: "selectable", presets: [128, 256, 512, 768], license: "Apache-2.0", current: false },
    ],
    modelPreparation: {
      state: "ready",
      profileId: "embeddinggemma-2-768",
      dimensions: 768,
      targetFingerprintId: "embedding:v1:sha256:" + "a".repeat(64),
      bytesCompleted: 350_000_000,
      bytesTotal: 350_000_000,
      artifactsCompleted: 3,
      artifactsTotal: 3,
    },
    reembeddingWorkflow: {
      migration,
      steps: [
        { id: "dry-run", label: "Dry run", state: migration ? "complete" : "next" },
        { id: "checkpoint", label: "Copy progress", state: migration?.state === "running" ? "current" : "pending" },
        { id: "switch", label: "Switch", state: migration?.state === "ready_to_switch" ? "current" : "pending" },
      ],
    },
    chatModels: {
      agents: [
        { id: "main", label: "Main Assistant", running: "anthropic/claude-sonnet-4-6", chosen: "anthropic/claude-sonnet-4-6", models: modelsCatalog },
      ],
    },
    compactionModels: {
      shared: "openai/gpt-5.4",
      agents: [{ id: "main", label: "Main Assistant", chosen: "", models: modelsCatalog }],
    },
    subagentModels: {
      workspaces: [{ id: "main", label: "Main", agents: [{ id: "main-worker", label: "Worker", running: "openai/gpt-5.4", chosen: "", models: modelsCatalog }] }],
    },
    temperaments: {
      presets: [
        { id: "calm", label: "Calm", legend: "Low reactivity, fast decay" },
        { id: "lively", label: "Lively", legend: "High reactivity" },
      ],
      agents: [
        { id: "default", label: "All other agents", running: "calm", chosen: "calm", fallback: "calm" },
        { id: "main", label: "Main Assistant", running: "calm", chosen: "", fallback: "calm" },
      ],
    },
    featureModels: {
      agents: [
        {
          id: "main",
          label: "Main Assistant",
          defaultModel: "anthropic/claude-sonnet-4-6",
          agentDefault: "",
          models: modelsCatalog,
          features: [
            { id: "merging", label: "Merging", card: "merging", model: "", inheritedModel: "openai/gpt-5.4" },
            { id: "skillMiner", label: "Skill Miner", card: "skill-miner", model: "google/gemini-3.1-pro", inheritedModel: "openai/gpt-5.4" },
          ],
        },
      ],
    },
    skillWorkshop: {
      available: true,
      mode: "host",
      counts: { pending: 1, active: 1, rejected: 2 },
      workspaces: [
        {
          id: "ws-main",
          agents: [
            {
              agentId: "main",
              proposals: [
                {
                  id: "11111111-2222-3333-4444-555555555555",
                  status: "pending_review",
                  bound: true,
                  title: "Deploy Checklist <img src=x onerror=alert(1)>",
                  skillName: "deploy-checklist",
                  category: "workflow",
                  description: "Verify tests before deploy",
                  benefit: "Fewer rollbacks",
                  instructions: "1. Run tests\n2. <script>alert(1)</script>",
                  confidence: 0.91,
                  memories: 6,
                  discoveredAt: "2026-12-01T10:00:00Z",
                },
                {
                  id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
                  status: "active",
                  bound: true,
                  title: "Weekly Review",
                  skillName: "weekly-review",
                  category: "routine",
                  description: "Summarize open items",
                  instructions: "Check weekly notes",
                  confidence: 0.88,
                  memories: 9,
                  discoveredAt: "2026-11-20T10:00:00Z",
                },
              ],
            },
          ],
        },
      ],
    },
    reminderDecision: {
      enabled: true,
      supported: true,
      writable: true,
      mode: "auto",
      route: "typesafe",
      typesafeAvailable: true,
      threads: 6,
      selectedModel: "d1-2b",
      models: [
        {
          id: "d1-2b",
          label: "LFM2.5-1.2B-Instruct",
          size: 800_000_000,
          seconds: 2.1,
          timeSeconds: 0.4,
          license: "LFM Open License v1.0",
          licenseUrl: "https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct",
          requiresLicense: true,
          acceptedAt: null,
          state: "missing",
          runtimeState: "stopped",
        },
        {
          id: "d1-0.6b",
          label: "Qwen-0.6B-Local",
          size: 420_000_000,
          seconds: 1.2,
          timeSeconds: 0.3,
          license: "Apache-2.0",
          requiresLicense: false,
          state: "ready",
          runtimeState: "failed",
          runtimeError: "server_start_failed",
        },
      ],
    },
    memoryHealth: {
      status: "ready",
      observedAt: Date.now() - 5_000,
      storage: { bytes: 12_345_678, complete: true },
      namespaces: [{ id: "agent_main", dimensions: 768, rows: 420 }],
      cards: {
        byAgent: [
          { id: "main", cards: 420 },
          { id: "idle-agent", cards: 0 },
        ],
        byPrimaryAgent: [{ id: "main", cards: 420 }],
        byWorkspace: [{ id: "ws-main", cards: 0 }],
        byUser: [{ id: "user-1", cards: 14 }],
      },
    },
    healthWatch: {
      status: "ready",
      llm: { state: "ready", failures: [] },
      gateway: { state: "ready", attempted: true, readable: true, signals: [] },
    },
    operations: {
      gc: { enabled: true, maxMemoryCount: 5000, agents: [{ id: "main", cards: 420, usedPct: 8, dbSizeMb: 12.1, activeAtGc: 400, archivedLastRun: 5 }] },
      pressure: { level: "ok", rssBytes: 300_000_000, heapUsedBytes: 120_000_000, warningBytes: 900_000_000, criticalBytes: 1_500_000_000, gateEnabled: true },
      runtime: [{ key: "recallTimeoutMs", label: "Recall timeout", value: 45000, unit: "ms" }],
    },
    workspaceMatrix: {
      defaultEnabled: true,
      overrides: [{ agentId: "main", workspace: "sandbox-ws", enabled: false, revision: 2 }],
      disabledWorkspaceEffects: ["automatic_capture", "automatic_recall"],
    },
    obsidianVault: {
      configured: true,
      confirmed: true,
      configuredCount: 1,
      candidates: 2,
      commands: [{ id: "detect", command: "plur1bus-obsidian detect --session <key>", purpose: "Detect vaults" }],
    },
    credentials: {
      embedding: { status: "not_required", source: null, path: "embedding.apiKey" },
      embeddingFallback: { status: "optional", source: null, path: "embedding.fallback.apiKey" },
      reranker: { status: "configured", source: "env_default", path: "COHERE_API_KEY" },
      merging: { status: "missing", source: "host_route", path: "merging.apiKey" },
      knowledgePromotion: { status: "missing", source: "host_route", path: "schicht15.apiKey" },
      skillMiner: { status: "missing", source: "host_route", path: "skillMiner.apiKey" },
      criticalPush: { status: "missing", source: "host_route", path: "criticalPush.apiKey" },
      emotionTier3: { status: "missing", source: "host_route", path: "emotion.t3.apiKey" },
      remindersJev: { status: "configured", source: "env_default", path: "TYPESAFE_API_KEY" },
      captureChunkingJev: { status: "configured", source: "plaintext", path: "captureChunkingJev.apiKey" },
    },
  };

  if (!includeControlUi) return { status };

  return {
    status,
    controlUi: {
      writeMode,
      compaction,
      rerankerKeys: { cohere: true, jina: false, voyage: false, remote: true },
      reembeddingConfirmed,
      settingsCatalog: describeDashboardSettingsCatalog(),
      featureCards: FEATURE_CARD_DEFINITIONS.map((c) => ({ ...c })),
      rerankerChoices: RERANKER_CHOICES.map((c) => ({ ...c })),
      embeddingProfiles: EMBEDDING_PREPARATION_CATALOG.map((p) => ({ ...p })),
    },
  };
}

export function createMockHost({
  connected = true,
  canWrite = true,
  canAdmin = false,
  basePath = "",
  locale = "en",
  statusPayload = buildRichMockPayload(),
  onAction = async (params) => ({ ok: true, code: "ok", message: `Applied ${params.action}` }),
  onAdminAction = null,
} = {}) {
  const rpcCalls = [];
  const navCalls = [];
  const registeredPages = [];
  const registeredNavs = [];
  let pageDisposed = false;
  let navDisposed = false;
  const ac = new AbortController();

  const host = {
    basePath,
    locale,
    signal: ac.signal,
    connection: { connected, canWrite, canAdmin },
    navigation: {
      openPage(target, opts) { navCalls.push({ target, opts }); },
    },
    ui: {
      registerPage(def) {
        registeredPages.push(def);
        return () => { pageDisposed = true; };
      },
      registerNavigation(def) {
        registeredNavs.push(def);
        return () => { navDisposed = true; };
      },
    },
    async request(method, params) {
      rpcCalls.push({ method, params });
      if (method === "plur1bus.control.status") {
        return typeof statusPayload === "function" ? statusPayload() : statusPayload;
      }
      if (method === "plur1bus.control.action") {
        return onAction(params);
      }
      if (method === "plur1bus.control.adminAction") {
        return (onAdminAction || onAction)(params);
      }
      return { code: "failed" };
    },
  };

  return {
    host,
    rpcCalls,
    navCalls,
    registeredPages,
    registeredNavs,
    abort: () => ac.abort(),
    isPageDisposed: () => pageDisposed,
    isNavDisposed: () => navDisposed,
  };
}

export async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setImmediate(r));
  }
}
