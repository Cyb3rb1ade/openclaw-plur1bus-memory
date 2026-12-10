import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";

import bridge from "../dist/control-ui/jev-key/index.js";
import {
  ADMIN_CONTROL_ACTIONS,
  buildCommandPaletteItems,
  CONTROL_UI_ACTION_METHOD,
  CONTROL_UI_ADMIN_ACTION_METHOD,
  isAdminControlAction,
  isLiveActivityActive,
  mountPlur1busApp,
  normalizeStatusPayload,
  resolveHostUrls,
  resolvePollDelayMs,
} from "../dist/control-ui/jev-key/app.js";
import { NATIVE_STYLES, STYLE_ELEMENT_ID } from "../dist/control-ui/jev-key/styles.js";
import { FALLBACK_RERANKER_CHOICES } from "../dist/control-ui/jev-key/views.js";
import {
  CAPTURE_CHUNKING_DE,
  EMBEDDING_FAMILIES_DE,
  FEATURE_CARDS_DE,
  GATEWAY_SIGNALS_DE,
  LLM_TASKS_DE,
  RERANKER_CHOICES_DE,
  RPC_RESULTS_DE,
  SETTINGS_DE,
  UNITS_DE,
  VALUE_LABELS_DE,
} from "../dist/control-ui/jev-key/catalog-de.js";
import { CAPTURE_CHUNKING_CHOICES, EMBEDDING_PREPARATION_CATALOG, RERANKER_CHOICES } from "../lib/setup/control-ui-write.js";
import { DASHBOARD_SETTINGS, describeDashboardSettingsCatalog } from "../lib/dashboard-settings.js";
import { FEATURE_CARD_DEFINITIONS } from "../lib/control-plane-projection.js";
import { GATEWAY_LOG_SIGNALS } from "../lib/health-watch.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

const ENTRY_PATH = resolve("dist/control-ui/jev-key/index.js");

/* --------------------------------------------------------------------------
 * TEST SUITES
 * -------------------------------------------------------------------------- */
describe("dist/control-ui/jev-key/index.js hard contracts & bridge", () => {
  it("contains ZERO top-level static import statements and runs in vm.runInNewContext", () => {
    const src = readFileSync(ENTRY_PATH, "utf8");
    assert.equal(/^\s*import\s+/m.test(src), false, "index.js must have zero top-level static imports");

    let addedListener = null;
    const sandbox = {
      URL,
      Set,
      Object,
      window: {
        location: { href: "http://127.0.0.1:18789/control", origin: "http://127.0.0.1:18789", assign() {} },
        addEventListener: (_t, fn) => { addedListener = fn; },
        removeEventListener: () => {},
      },
      document: { querySelectorAll: () => [] },
    };
    vm.runInNewContext(`let bridge; ${src.replace("export default", "bridge =")}; globalThis.__b = bridge;`, sandbox);
    assert.equal(sandbox.__b.id, "memory-lancedb-namespaced");
    const dispose = sandbox.__b.activate({
      connection: { connected: true, canWrite: true },
      signal: new AbortController().signal,
      request: async () => ({ code: "jev_key_saved" }),
    });
    assert.equal(typeof addedListener, "function");
    assert.equal(typeof dispose, "function");
    dispose();
  });

  it("registers native page & deduplicated sidebar navigation with exact id 'plur1bus' and disposes cleanly", () => {
    const listeners = [];
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = {
      location: { href: "http://127.0.0.1:18789/", origin: "http://127.0.0.1:18789", assign() {} },
      addEventListener: (t, fn) => listeners.push([t, fn]),
      removeEventListener: (_t, fn) => {
        const idx = listeners.findIndex(([, f]) => f === fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    globalThis.document = { querySelectorAll: () => [] };
    try {
      const mock = createMockHost();
      const dispose = bridge.activate(mock.host);

      assert.equal(mock.registeredPages.length, 1);
      assert.equal(mock.registeredPages[0].id, "plur1bus");
      assert.equal(mock.registeredPages[0].label, "PLUR1BUS");
      assert.equal(typeof mock.registeredPages[0].mount, "function");

      assert.equal(mock.registeredNavs.length, 1);
      assert.equal(mock.registeredNavs[0].id, "plur1bus");
      assert.deepEqual(mock.registeredNavs[0].page, { id: "plur1bus" });
      assert.equal(mock.registeredNavs[0].icon, "database");
      assert.equal(listeners.length, 1);

      dispose();
      assert.equal(listeners.length, 0);
      assert.equal(mock.isPageDisposed(), true);
      assert.equal(mock.isNavDisposed(), true);
    } finally {
      globalThis.window = prevWin;
      globalThis.document = prevDoc;
    }
  });

  it("relays allowlisted plur1bus:navigate (/config, /secrets) with basePath and rejects untrusted targets", async () => {
    const assignedUrls = [];
    let msgHandler = null;
    const fakeFrameWindow = { postMessage() {} };
    const fakeFrame = {
      isConnected: true,
      contentWindow: fakeFrameWindow,
      src: "http://127.0.0.1:18789/openclaw/plugins/memory-lancedb-namespaced/control",
    };

    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = {
      location: {
        href: "http://127.0.0.1:18789/openclaw/plugin",
        origin: "http://127.0.0.1:18789",
        assign: (u) => assignedUrls.push(u),
      },
      addEventListener: (_t, fn) => { msgHandler = fn; },
      removeEventListener: () => {},
    };
    globalThis.document = { querySelectorAll: () => [fakeFrame] };

    try {
      const mock = createMockHost({ basePath: "/openclaw" });
      const dispose = bridge.activate(mock.host);

      // Valid /config & /secrets from verified sandboxed dashboard iframe
      await msgHandler({ origin: "null", source: fakeFrameWindow, data: { type: "plur1bus:navigate", target: "/config" } });
      await msgHandler({ origin: "null", source: fakeFrameWindow, data: { type: "plur1bus:navigate", target: "/secrets" } });
      assert.deepEqual(assignedUrls, [
        "http://127.0.0.1:18789/openclaw/settings/general",
        "http://127.0.0.1:18789/openclaw/settings/secrets",
      ]);

      // Rejected: arbitrary path, external URL, extra key, wrong origin, unknown source
      await msgHandler({ origin: "null", source: fakeFrameWindow, data: { type: "plur1bus:navigate", target: "/admin" } });
      await msgHandler({ origin: "null", source: fakeFrameWindow, data: { type: "plur1bus:navigate", target: "https://evil.example/config" } });
      await msgHandler({ origin: "null", source: fakeFrameWindow, data: { type: "plur1bus:navigate", target: "/config", extra: 1 } });
      await msgHandler({ origin: "http://127.0.0.1:18789", source: fakeFrameWindow, data: { type: "plur1bus:navigate", target: "/config" } });
      await msgHandler({ origin: "null", source: {}, data: { type: "plur1bus:navigate", target: "/config" } });
      assert.equal(assignedUrls.length, 2);

      dispose();
    } finally {
      globalThis.window = prevWin;
      globalThis.document = prevDoc;
    }
  });

  it("dynamically loads app.js from registered page mount() and handles disposal cleanly", async () => {
    const { doc, win } = createFakeDom();
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = {
      ...win,
      location: { href: "http://127.0.0.1:18789/", origin: "http://127.0.0.1:18789", assign() {} },
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = doc;
    try {
      const mock = createMockHost();
      const disposeBridge = bridge.activate(mock.host);
      const container = doc.createElement("div");
      doc.body.appendChild(container);

      const handle = mock.registeredPages[0].mount(container, { host: mock.host, signal: mock.host.signal, props: { tab: "overview" } });
      await flushMicrotasks(12);

      assert.ok(doc.getElementById(STYLE_ELEMENT_ID), "scoped native styles must be injected");
      assert.ok(container.textContent.includes("Overview & Health"));

      handle.dispose();
      assert.equal(doc.getElementById(STYLE_ELEMENT_ID), null, "scoped native styles must be cleaned up on dispose");
      disposeBridge();
    } finally {
      globalThis.window = prevWin;
      globalThis.document = prevDoc;
    }
  });
});

describe("Native Control UI SPA views, write gating, RPCs & 2026 UX", () => {
  it("normalizes both full { status, controlUi } and legacy { status } payloads cleanly", () => {
    const full = normalizeStatusPayload(buildRichMockPayload());
    assert.equal(full.writeMode, "all");
    assert.ok(full.allSettings.length >= 180, "includes full backend settingsCatalog");
    assert.ok(full.pendingSet.has("reranker"));
    assert.ok(full.pendingSet.has("chat:main"));

    const legacy = normalizeStatusPayload(buildRichMockPayload({ includeControlUi: false }));
    assert.equal(legacy.writeMode, "off");
    assert.equal(legacy.controlUi, null);
    assert.ok(legacy.featureCards.length > 0);
    assert.ok(legacy.settingsByCard.get("capture").length >= 2);
  });

  it("enforces write gating across off, reranker, all, and !canWrite", async () => {
    // 1. writeMode: "off"
    {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({ statusPayload: buildRichMockPayload({ writeMode: "off" }) });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "features" } });
      await flushMicrotasks();
      assert.ok(container.textContent.includes("Read-only mode"));
      const switches = container.querySelectorAll('[role="switch"]');
      assert.ok(switches.length > 0);
      assert.equal(switches.every((s) => s.disabled), true);
      handle.dispose();
    }

    // 2. writeMode: "reranker" — reranker switches enabled, other settings disabled
    {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({ statusPayload: buildRichMockPayload({ writeMode: "reranker" }) });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "features" } });
      await flushMicrotasks();
      assert.ok(container.textContent.includes("Reranker-only write mode"));
      const switches = container.querySelectorAll('[role="switch"]');
      assert.equal(switches.every((s) => s.disabled), true, "setting switches must remain disabled in reranker mode");

      const rerankerCard = container.querySelector('[data-card-id="reranker"]');
      const switchBtns = rerankerCard.querySelectorAll("button").filter((b) => b.textContent === "Switch" && !b.disabled);
      assert.ok(switchBtns.length >= 2, "local-jina / cohere / remote / disabled reranker switches must be enabled");
      switchBtns[0].click();
      await flushMicrotasks();
      const actionCall = mock.rpcCalls.find((c) => c.method === "plur1bus.control.action");
      assert.equal(actionCall.params.action, "reranker.set");
      handle.dispose();
    }

    // 3. writeMode: "all" with canWrite: false
    {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({ canWrite: false, statusPayload: buildRichMockPayload({ writeMode: "all" }) });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "features" } });
      await flushMicrotasks();
      assert.ok(container.textContent.includes("operator.write"));
      assert.equal(container.querySelectorAll('[role="switch"]').every((s) => s.disabled), true);
      handle.dispose();
    }
  });

  it("renders all 7 views, triggers Overview compaction & Features switches, and expands pending diff bar", async () => {
    const { doc } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const mock = createMockHost({ basePath: "/oc" });
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "overview" } });
    await flushMicrotasks();

    // Pending-reload bar expands exact keys
    const pendingBar = container.querySelector('[data-pending-bar="true"]');
    assert.ok(pendingBar);
    const showDiffBtn = pendingBar.querySelectorAll("button").find((b) => b.textContent.includes("Show changed keys"));
    assert.ok(showDiffBtn);
    showDiffBtn.click();
    assert.ok(container.textContent.includes("chat:main"));
    assert.ok(container.textContent.includes("embedding.profile"));

    // Overview: click Compact on agent partition -> compaction.start + status refresh
    const compactBtn = container.querySelectorAll("button").find((b) => b.textContent === "Compact");
    assert.ok(compactBtn);
    compactBtn.click();
    await flushMicrotasks();
    const compactCall = mock.rpcCalls.find((c) => c.params?.action === "compaction.start");
    assert.deepEqual(compactCall.params.payload, { partition: "main" });
    assert.ok(mock.rpcCalls.filter((c) => c.method === "plur1bus.control.status").length >= 2, "refreshes status after write");

    // Navigate to Features & toggle a pill switch -> setting.set
    const featuresNav = container.querySelector('[data-nav-tab="features"]');
    featuresNav.click();
    assert.equal(mock.navCalls.at(-1).target.params.tab, "features");

    const dtRow = container.querySelector('[data-setting-id="feature.decisionTrace"]');
    assert.ok(dtRow);
    const dtSwitch = dtRow.querySelector('[role="switch"]');
    assert.equal(dtSwitch.getAttribute("aria-checked"), "false");
    dtSwitch.click();
    await flushMicrotasks();
    const setCall = mock.rpcCalls.find((c) => c.params?.action === "setting.set");
    assert.deepEqual(setCall.params.payload, { setting: "feature.decisionTrace", value: "true" });

    // Navigate to Workspaces & check all 10 credential rows + basePath host links
    container.querySelector('[data-nav-tab="workspaces"]').click();
    assert.ok(container.textContent.includes("Reminders Jev"));
    assert.ok(container.textContent.includes("Capture Chunking Jev"));
    assert.deepEqual(resolveHostUrls(mock.host), {
      config: "/oc/settings/general",
      secrets: "/oc/settings/secrets",
    });
    const links = container.querySelectorAll("a").map((a) => a.getAttribute("href"));
    assert.ok(links.includes("/oc/settings/general"));
    assert.ok(links.includes("/oc/settings/secrets"));

    handle.dispose();
  });

  it("filters 85+ models via searchable combobox and dispatches chat.model & feature.model", async () => {
    const { doc } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const mock = createMockHost();
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "models" } });
    try {
      await flushMicrotasks();

      // Open Chat Model combobox for main
      const chatTrigger = container.querySelector('[aria-label="Chat model for main"]');
      assert.ok(chatTrigger);
      chatTrigger.click();
      const popover = container.querySelector(".pb-combo-popover");
      assert.ok(popover);
      const comboSearch = popover.querySelector("input");
      assert.ok(comboSearch);
      comboSearch.value = "gemini";
      comboSearch.dispatchEvent({ type: "input" });
      const opts = popover.querySelectorAll('[role="option"]');
      assert.equal(opts.length, 1);
      assert.ok(opts[0].textContent.includes("Gemini 3.1 Pro"));
      opts[0].click();
      await flushMicrotasks();

      const chatCall = mock.rpcCalls.find((c) => c.params?.action === "chat.model");
      assert.deepEqual(chatCall.params.payload, { agent: "main", chat_model: "google/gemini-3.1-pro" });
    } finally {
      handle.dispose();
    }
  });

  it("safely renders untrusted skill HTML via textContent and requires two-step confirm for decline", async () => {
    const { doc } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    // 7.26.0: declining a Workshop-bound proposal runs on the plugin's admin client, so it needs operator.admin.
    const mock = createMockHost({ canAdmin: true });
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "skills" } });
    await flushMicrotasks();

    // Untrusted tags remain literal text, zero injected <img> or <script> nodes
    assert.equal(container.querySelectorAll("img").length, 0);
    assert.equal(container.querySelectorAll("script").length, 0);
    assert.ok(container.textContent.includes("Deploy Checklist <img src=x onerror=alert(1)>"));

    // Decline opens confirmation modal before sending skill.reject
    const declineBtn = container.querySelectorAll("button").find((b) => b.textContent === "Decline");
    assert.ok(declineBtn);
    declineBtn.click();
    assert.equal(mock.rpcCalls.some((c) => c.params?.action === "skill.reject"), false, "must confirm before rejecting");

    const confirmBtn = container.querySelector('[role="dialog"]').querySelectorAll("button").find((b) => b.textContent === "Confirm");
    assert.ok(confirmBtn);
    confirmBtn.click();
    await flushMicrotasks();
    const rejectCall = mock.rpcCalls.find((c) => c.params?.action === "skill.reject");
    assert.deepEqual(rejectCall.params.payload, { agent: "main", proposal: "11111111-2222-3333-4444-555555555555" });
    handle.dispose();
  });

  it("7.25.4: skill approve/retire are admin-tier in the SPA and match the server classifier", async () => {
    const { controlActionTier } = await import("../lib/setup/control-ui-write.js");
    for (const action of ["skill.approve", "skill.retire", "skill.reject"]) {
      const form = new URLSearchParams({ agent: "main", proposal: "11111111-2222-3333-4444-555555555555" });
      assert.equal(isAdminControlAction(action, {}), controlActionTier(action, form) === "admin", action);
    }
    const run = async (canAdmin) => {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({ canAdmin });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "skills" } });
      await flushMicrotasks();
      return { container, mock, handle };
    };
    const noAdmin = await run(false);
    try {
      const buttons = noAdmin.container.querySelectorAll("button").filter((b) => ["Approve", "Finish approval", "Withdraw"].includes(b.textContent));
      for (const b of buttons) { assert.ok(b.disabled, `${b.textContent} locked without admin`); b.click(); }
      await flushMicrotasks();
      assert.ok(noAdmin.container.querySelector('[data-admin-required="true"]'), "admin hint shown");
      assert.equal(noAdmin.mock.rpcCalls.some((c) => /^skill\.(approve|retire)$/.test(c.params?.action)), false);
      const decline = noAdmin.container.querySelectorAll("button").find((b) => b.textContent === "Decline");
      assert.ok(decline && decline.disabled, "declining a Workshop-bound proposal is locked without admin (7.26.0)");
    } finally { noAdmin.handle.dispose(); }
    const admin = await run(true);
    try {
      const approve = admin.container.querySelectorAll("button").find((b) => b.textContent === "Approve");
      assert.ok(approve && !approve.disabled);
      approve.click();
      await flushMicrotasks();
      const call = admin.mock.rpcCalls.find((c) => c.params?.action === "skill.approve");
      assert.equal(call?.method, CONTROL_UI_ADMIN_ACTION_METHOD);
    } finally { admin.handle.dispose(); }
  });

  it("exposes all 18 embedding targets grouped by family with CC-BY-NC-4.0 license gate & re-embedding expired-confirm recovery", async () => {
    const { doc } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const mock = createMockHost({
      canAdmin: true,
      statusPayload: buildRichMockPayload({
        reembeddingConfirmed: false,
        migration: {
          id: "mig-42",
          state: "planned",
          processed: 0,
          total: 420,
          targetDimensions: 768,
          failureCode: "probe_mismatch",
        },
      }),
    });
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
    await flushMicrotasks();

    // All 4 model families rendered with display labels
    assert.ok(container.textContent.includes("JinaAI v5 Text Nano"));
    assert.ok(container.textContent.includes("EmbeddingGemma 2"));
    assert.ok(container.textContent.includes("JinaAI v3 Multilingual"));
    assert.ok(container.textContent.includes("E5 Multilingual Small"));

    // Expired confirmation banner + failureCode visible
    assert.ok(container.textContent.includes("confirmation token expired"));
    assert.ok(container.textContent.includes("probe_mismatch"));

    // CC-BY-NC-4.0 Prepare button disabled until license checkbox ticked
    const jinaCard = container.querySelectorAll(".pb-card").find((c) => c.textContent.includes("JinaAI v5 Text Nano"));
    const prepBtnBefore = jinaCard.querySelectorAll("button").find((b) => b.textContent === "Prepare target");
    assert.equal(prepBtnBefore.disabled, true);
    const checkbox = jinaCard.querySelector('input[type="checkbox"]');
    checkbox.click();
    const jinaCardAfter = container.querySelectorAll(".pb-card").find((c) => c.textContent.includes("JinaAI v5 Text Nano"));
    const prepBtnAfter = jinaCardAfter.querySelectorAll("button").find((b) => b.textContent === "Prepare target");
    assert.equal(prepBtnAfter.disabled, false);
    prepBtnAfter.click();
    await flushMicrotasks();

    const embCall = mock.rpcCalls.find((c) => c.params?.action === "embedding.profile");
    assert.equal(embCall.params.payload.profile, "jina-v5-nano-768");
    assert.equal(embCall.params.payload.accept_license, "yes");
    handle.dispose();
  });

  it("allows retrying failed/interrupted model preparation and shows dry-run recovery on expired running/validating/ready_to_switch migrations", async () => {
    // 1. Failed preparation on selected profileId must NOT mark Prepared target and must expose license checkbox + retry button
    {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const payload = buildRichMockPayload();
      payload.status.modelPreparation = {
        state: "failed",
        profileId: "jina-v5-nano-768",
        dimensions: 768,
        errorCode: "non_commercial_license_acknowledgement_required",
      };
      const mock = createMockHost({ statusPayload: payload });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
      try {
        await flushMicrotasks();
        const jinaCard = container.querySelectorAll(".pb-card").find((c) => c.textContent.includes("JinaAI v5 Text Nano"));
        assert.equal(jinaCard.textContent.includes("Prepared target"), false, "failed profile must not show Prepared target");
        const checkbox = jinaCard.querySelector('input[type="checkbox"]');
        assert.ok(checkbox, "failed CC-BY-NC-4.0 profile must still render license checkbox for retry");
        checkbox.click();
        const jinaCardAfter = container.querySelectorAll(".pb-card").find((c) => c.textContent.includes("JinaAI v5 Text Nano"));
        const retryBtn = jinaCardAfter.querySelectorAll("button").find((b) => b.textContent === "Prepare target");
        assert.ok(retryBtn && !retryBtn.disabled);
        retryBtn.click();
        await flushMicrotasks();
        assert.ok(mock.rpcCalls.some((c) => c.params?.action === "embedding.profile" && c.params?.payload?.profile === "jina-v5-nano-768"));
      } finally {
        handle.dispose();
      }
    }

    // 2. Expired confirmation on running, validating, AND ready_to_switch must render recovery dry-run button
    for (const migState of ["running", "validating", "ready_to_switch"]) {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({
        canAdmin: true,
        statusPayload: buildRichMockPayload({
          reembeddingConfirmed: false,
          migration: { id: `mig-${migState}`, state: migState, processed: 100, total: 420, targetDimensions: 768 },
        }),
      });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
      try {
        await flushMicrotasks();
        assert.ok(container.textContent.includes("confirmation token expired"), `expired banner shown for ${migState}`);
        const planBtn = container.querySelectorAll("button").find((b) => b.textContent === "Start dry run (Plan)");
        assert.ok(planBtn, `recovery reembedding.plan button must render for expired ${migState}`);
        planBtn.click();
        await flushMicrotasks();
        assert.ok(
          mock.rpcCalls.some((c) => c.method === CONTROL_UI_ADMIN_ACTION_METHOD && c.params?.action === "reembedding.plan"),
          `reembedding.plan must dispatch via ${CONTROL_UI_ADMIN_ACTION_METHOD} for ${migState}`,
        );
        assert.equal(
          mock.rpcCalls.some((c) => c.method === CONTROL_UI_ACTION_METHOD && String(c.params?.action || "").startsWith("reembedding.")),
          false,
          `reembedding.* must never use ${CONTROL_UI_ACTION_METHOD}`,
        );
      } finally {
        handle.dispose();
      }
    }

    // 3. Fallback local-bge model matches backend catalog & KPI grid uses balanced 3-col layout (no orphan 6th card)
    const fallbackBge = FALLBACK_RERANKER_CHOICES.find((c) => c.id === "local-bge");
    assert.equal(fallbackBge?.model, "woxpas-ai/bge-reranker-v2-m3-onnx");
    assert.ok(NATIVE_STYLES.includes("grid-template-columns: repeat(3, minmax(0, 1fr))"));
  });

  it("supports Reminders local model LFM license gate, restart, Cmd+K quick jump, DE/EN toggle & adaptive polling detection", async () => {
    const { doc } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const mock = createMockHost();
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "reminders" } });
    try {
      await flushMicrotasks();

      // Restart button for failed local model runtime
      const restartBtn = container.querySelectorAll("button").find((b) => b.textContent === "Restart server");
      assert.ok(restartBtn);
      restartBtn.click();
      await flushMicrotasks();
      assert.ok(mock.rpcCalls.some((c) => c.params?.action === "reminderDecision.restart"));

      // LFM license checkbox gates Download button for d1-2b -> reminderDecision.download
      const dlRow = container.querySelectorAll("tr").find((r) => r.textContent.includes("LFM2.5-1.2B-Instruct"));
      const dlBtnBefore = dlRow.querySelectorAll("button").find((b) => b.textContent === "Download");
      assert.equal(dlBtnBefore.disabled, true);
      dlRow.querySelector('input[type="checkbox"]').click();
      const dlRowAfter = container.querySelectorAll("tr").find((r) => r.textContent.includes("LFM2.5-1.2B-Instruct"));
      const dlBtnAfter = dlRowAfter.querySelectorAll("button").find((b) => b.textContent === "Download");
      assert.equal(dlBtnAfter.disabled, false);
      dlBtnAfter.click();
      await flushMicrotasks();
      const dlCall = mock.rpcCalls.find((c) => c.params?.action === "reminderDecision.download");
      assert.deepEqual(dlCall.params.payload, { model: "d1-2b", accept_license: "yes" });

      // Instant DE/EN language switch
      container.querySelector('[data-lang-btn="de"]').click();
      assert.ok(container.textContent.includes("Reminder-Erkennung"));
      assert.ok(container.textContent.includes("Übersicht & Gesundheit"));

      // Cmd/Ctrl+K Command Palette opens, filters, and jumps to setting
      doc.dispatchEvent({ type: "keydown", key: "k", metaKey: true });
      const dialog = container.querySelector('[role="dialog"]');
      assert.ok(dialog);
      const cmdInput = dialog.querySelector("input");
      cmdInput.value = "capture.maxLength";
      cmdInput.dispatchEvent({ type: "input" });
      const firstResult = dialog.querySelector('[role="option"]');
      assert.ok(firstResult);
      assert.ok(firstResult.textContent.includes("Max capture length"));
      firstResult.click();
      assert.equal(mock.navCalls.at(-1).target.params.tab, "features");

      // Verify adaptive polling helper
      const idlePayload = buildRichMockPayload();
      assert.equal(isLiveActivityActive(idlePayload.status, idlePayload.controlUi), false);
      assert.equal(isLiveActivityActive(idlePayload.status, { ...idlePayload.controlUi, compaction: { active: "main" } }), true);
      assert.equal(isLiveActivityActive({ ...idlePayload.status, modelPreparation: { state: "downloading" } }, idlePayload.controlUi), true);

      // Command palette builder returns structured categories
      const items = buildCommandPaletteItems({
        status: idlePayload.status,
        featureCards: idlePayload.status.featureCards,
        allSettings: idlePayload.status.settings.byCard.capture,
        t: (k) => k,
      });
      assert.ok(items.some((i) => i.kind === "view"));
      assert.ok(items.some((i) => i.kind === "feature"));
      assert.ok(items.some((i) => i.kind === "setting"));
      assert.ok(items.some((i) => i.kind === "agent"));
      assert.ok(items.some((i) => i.kind === "skill"));
    } finally {
      handle.dispose();
    }
  });

  it("Phase 3: renders zero-innerHTML createElementNS SVG charts, interactive pipeline/donut/partition clicks, gauges, supersession chart & sortable table", async () => {
    // 1. Static XSS check: zero unsafe HTML sinks across all native SPA modules
    for (const file of ["index.js", "app.js", "charts.js", "views.js", "styles.js", "i18n.js", "catalog-de.js"]) {
      const src = readFileSync(resolve("dist/control-ui/jev-key", file), "utf8");
      assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(src), false, `${file} must never use unsafe HTML sinks`);
    }

    const { doc } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const mock = createMockHost();
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "overview" } });
    try {
      await flushMicrotasks();

      // SVG charts created via createElementNS("http://www.w3.org/2000/svg", ...)
      const svgs = container.querySelectorAll("svg");
      assert.ok(svgs.length >= 8, "expected pipeline, donut, partition bars, capacity gauges, and KPI sparklines");
      assert.equal(svgs.every((s) => s.namespaceURI === "http://www.w3.org/2000/svg"), true);

      // Pipeline diagram renders all 10 architecture nodes, reads recall.lexicalArm.mode accurately, and avoids title ellipsis
      const pipeNodes = container.querySelectorAll("[data-pipeline-node]");
      assert.equal(pipeNodes.length, 10);
      const recallNode = container.querySelector('[data-pipeline-node="recall"]');
      assert.ok(recallNode.textContent.includes("Recall + FTS"), "recall pipeline title must not truncate");
      assert.ok(recallNode.textContent.includes("lexical on"), "recall.lexicalArm.mode=on must display lexical on");
      for (const node of pipeNodes) {
        const titleText = node.querySelectorAll("text")[0]?.textContent || "";
        assert.equal(titleText.includes("…"), false, `pipeline title "${titleText}" must not be truncated`);
      }
      const embNode = container.querySelector('[data-pipeline-node="embedding"]');
      embNode.click();
      assert.equal(mock.navCalls.at(-1).target.params.tab, "embeddings");

      // Return to overview & test Feature Donut click-to-filter
      container.querySelector('[data-nav-tab="overview"]').click();
      const blockedLegend = container.querySelector('[data-donut-legend="off"]');
      assert.ok(blockedLegend);
      blockedLegend.click();
      assert.equal(mock.navCalls.at(-1).target.params.tab, "features");
      // Verify Supersession SVG chart is rendered on Features tab
      assert.ok(container.querySelector('[data-supersession-bar="main"]'));

      // Return to overview & test Partition Bar Chart Cards <-> Storage toggle & bar click filter
      container.querySelector('[data-nav-tab="overview"]').click();
      const storageMetricBtn = container.querySelector('[data-chart-metric="storage"]');
      assert.ok(storageMetricBtn);
      storageMetricBtn.click();
      assert.equal(container.querySelector('[data-chart-metric="storage"]').getAttribute("aria-checked"), "true");

      const mainBar = container.querySelector('[data-partition-bar="main"]');
      assert.ok(mainBar);
      mainBar.click();
      const partSearch = container.querySelector('[data-focus-key="partition-search"]');
      assert.equal(partSearch.value, "main", "clicking partition bar filters table below");
      // Clicking again clears filter
      container.querySelector('[data-partition-bar="main"]').click();
      assert.equal(container.querySelector('[data-focus-key="partition-search"]').value, "");

      // Capacity radial gauges rendered for RSS + top GC agent
      assert.ok(container.querySelector('[data-gauge-id="rss"]'));
      assert.ok(container.querySelector('[data-gauge-id="gc:main"]'));

      // Sortable Agent Partitions table headers toggle aria-sort & reorder rows
      const nameSortBtn = container.querySelector('[data-sort-col="name"]');
      assert.ok(nameSortBtn);
      nameSortBtn.click();
      assert.equal(container.querySelector('[data-sort-col="name"]').parentNode.getAttribute("aria-sort"), "ascending");
      container.querySelector('[data-sort-col="name"]').click();
      assert.equal(container.querySelector('[data-sort-col="name"]').parentNode.getAttribute("aria-sort"), "descending");
      const storageSortBtn = container.querySelector('[data-sort-col="storage"]');
      assert.ok(storageSortBtn);
      storageSortBtn.click();
      assert.equal(container.querySelector('[data-sort-col="storage"]').parentNode.getAttribute("aria-sort"), "descending");
    } finally {
      handle.dispose();
    }
  });

  it("Phase 3: supports Live Auto-Reload cadence persistence, KPI sparkline growth across polls, and accessible DE/EN ? help popovers", async () => {
    const { doc, win } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let pollCount = 0;
    const mock = createMockHost({
      statusPayload: () => {
        pollCount += 1;
        const p = buildRichMockPayload();
        p.status.memoryHealth.cards.byAgent[0].cards = 420 + pollCount * 5;
        return p;
      },
    });
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "overview" } });
    try {
      await flushMicrotasks();

      // 1. Live Auto-Reload Control Bar & cadence selector persistence
      const cadence = container.querySelector('[data-live-cadence="true"]');
      assert.ok(cadence);
      assert.ok(container.querySelector('[data-live-elapsed="true"]'));
      cadence.value = "10000";
      cadence.dispatchEvent({ type: "change" });
      assert.equal(win.sessionStorage.getItem("plur1bus:liveCadence"), "10000");

      const pausedSel = container.querySelector('[data-live-cadence="true"]');
      pausedSel.value = "paused";
      pausedSel.dispatchEvent({ type: "change" });
      assert.equal(win.sessionStorage.getItem("plur1bus:liveCadence"), "paused");
      assert.ok(container.querySelector(".pb-live-dot").classList.contains("is-paused"));

      // Verify resolvePollDelayMs across all 5 modes
      const sample = buildRichMockPayload();
      assert.equal(resolvePollDelayMs("paused", sample.status, sample.controlUi), null);
      assert.equal(resolvePollDelayMs("3000", sample.status, sample.controlUi), 3000);
      assert.equal(resolvePollDelayMs("10000", sample.status, sample.controlUi), 10000);
      assert.equal(resolvePollDelayMs("30000", sample.status, sample.controlUi), 30000);
      assert.equal(resolvePollDelayMs("auto", sample.status, sample.controlUi), 20000);
      assert.equal(resolvePollDelayMs("auto", sample.status, { ...sample.controlUi, compaction: { active: "main" } }), 3000);

      // 2. KPI Sparklines accumulate session telemetry samples across polls
      const sparkBefore = container.querySelectorAll("[data-sparkline-samples]");
      assert.equal(sparkBefore.length, 4);
      assert.equal(sparkBefore[0].getAttribute("data-sparkline-samples"), "1");
      const refreshBtn = container.querySelectorAll("button").find((b) => b.textContent === "Refresh");
      refreshBtn.click();
      await flushMicrotasks();
      const sparkAfter = container.querySelectorAll("[data-sparkline-samples]");
      assert.equal(sparkAfter[0].getAttribute("data-sparkline-samples"), "2");

      // 3. Accessible ? Help/Info popovers: click toggle, Escape close, and EN/DE localization
      const helpTips = container.querySelectorAll(".pb-help-tip");
      assert.ok(helpTips.length >= 10, "expected ? help triggers across KPIs, charts, live bar, and tables");
      const firstTip = helpTips[0];
      const firstWrap = firstTip.parentNode;
      assert.equal(firstTip.getAttribute("aria-expanded"), "false");
      firstTip.click();
      assert.equal(firstWrap.classList.contains("is-open"), true);
      assert.equal(firstTip.getAttribute("aria-expanded"), "true");
      assert.ok(firstWrap.textContent.includes("Effect:"));

      // Escape closes open popover cleanly
      doc.dispatchEvent({ type: "keydown", key: "Escape" });
      assert.equal(firstWrap.classList.contains("is-open"), false);
      assert.equal(firstTip.getAttribute("aria-expanded"), "false");

      // Switch to German and verify localized ? help popover & Wirkung label
      container.querySelector('[data-lang-btn="de"]').click();
      const deTipWrap = container.querySelector(".pb-help-wrap");
      assert.ok(deTipWrap.textContent.includes("Wirkung:"));
    } finally {
      handle.dispose();
    }
  });

  it("v7.25.1 DE completeness: translates 100% of all 206 settings, 34 feature cards, choices, tasks, signals, and RPC toasts", async () => {
    // 1. Every single one of all 206 DASHBOARD_SETTINGS has non-empty German label & help
    assert.ok(DASHBOARD_SETTINGS.length >= 206);
    const missingSettings = DASHBOARD_SETTINGS
      .filter((s) => !SETTINGS_DE[s.id]?.label?.trim() || !SETTINGS_DE[s.id]?.help?.trim())
      .map((s) => s.id);
    assert.deepEqual(missingSettings, [], `Missing German translations for settings: ${missingSettings.join(", ")}`);

    // 2. Every single one of all 34 FEATURE_CARD_DEFINITIONS has non-empty German label & purpose
    assert.equal(FEATURE_CARD_DEFINITIONS.length, 34);
    const missingCards = FEATURE_CARD_DEFINITIONS
      .filter((c) => !FEATURE_CARDS_DE[c.id]?.label?.trim() || !FEATURE_CARDS_DE[c.id]?.purpose?.trim())
      .map((c) => c.id);
    assert.deepEqual(missingCards, [], `Missing German translations for feature cards: ${missingCards.join(", ")}`);

    // 3. Every unit and valueLabel across DASHBOARD_SETTINGS is covered
    for (const s of DASHBOARD_SETTINGS) {
      if (s.unit) assert.ok(UNITS_DE[s.unit], `Missing UNITS_DE for "${s.unit}"`);
      if (s.valueLabels) {
        for (const [k, v] of Object.entries(s.valueLabels)) {
          assert.ok(VALUE_LABELS_DE[v] || VALUE_LABELS_DE[k], `Missing VALUE_LABELS_DE for "${k}: ${v}"`);
        }
      }
    }

    // 4. All 4 Capture Chunking choices, 7 Rerankers, 4 Embedding families, 4 Gateway signals & 21 LLM tasks covered
    for (const c of CAPTURE_CHUNKING_CHOICES) {
      assert.ok(CAPTURE_CHUNKING_DE[c.id]?.label && CAPTURE_CHUNKING_DE[c.id]?.detail, `Missing CAPTURE_CHUNKING_DE.${c.id}`);
    }
    for (const r of RERANKER_CHOICES) {
      assert.ok(RERANKER_CHOICES_DE[r.id]?.label && RERANKER_CHOICES_DE[r.id]?.detail, `Missing RERANKER_CHOICES_DE.${r.id}`);
    }
    for (const fam of new Set(EMBEDDING_PREPARATION_CATALOG.map((e) => e.family))) {
      assert.ok(EMBEDDING_FAMILIES_DE[fam]?.familyLabel && EMBEDDING_FAMILIES_DE[fam]?.description, `Missing EMBEDDING_FAMILIES_DE.${fam}`);
    }
    for (const sig of GATEWAY_LOG_SIGNALS) {
      assert.ok(GATEWAY_SIGNALS_DE[sig.id], `Missing GATEWAY_SIGNALS_DE.${sig.id}`);
    }
    assert.equal(Object.keys(LLM_TASKS_DE).length, 21);
    for (const code of [
      "setting_saved", "reranker_switched", "capture_chunking_switched", "jev_key_saved",
      "chat_model_saved", "compaction_model_saved", "temperament_saved", "feature_model_saved",
      "embedding_profile_switched", "reembedding_planned", "compaction_started",
      "skill_approved", "denied_mode", "failed",
    ]) {
      assert.ok(RPC_RESULTS_DE[code], `Missing RPC_RESULTS_DE.${code}`);
    }

    // 5. Desktop sidebar widened to >= 256px so "Übersicht & Gesundheit" never clips beside badges
    assert.ok(NATIVE_STYLES.includes("grid-template-columns: 258px minmax(0, 1fr)"));

    // 6. Live DE DOM check across Overview, Features (with DE RPC toast), Models, and Workspaces
    const { doc } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const dePayload = buildRichMockPayload({ language: "de" });
    dePayload.status.healthWatch.gateway.signals = [
      { id: "agent-db-cleanup", label: "Agent database cleanup failed", count: 1, lastAt: Date.now() - 10_000, state: "failed" },
    ];
    const mock = createMockHost({
      locale: "de-DE",
      statusPayload: dePayload,
      onAction: async () => ({ ok: true, code: "setting_saved", message: "English fallback message" }),
    });
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "overview" } });
    try {
      await flushMicrotasks();
      assert.ok(container.textContent.includes("Bereinigung der Agent-Datenbank fehlgeschlagen"));
      assert.ok(container.textContent.includes("Fingerabdruck"));

      // Features view renders German feature card titles/purposes, settings, capture modes, rerankers & DE toast
      container.querySelector('[data-nav-tab="features"]').click();
      assert.ok(container.textContent.includes("Entscheidungs-Spur"));
      assert.ok(container.textContent.includes("Speichert jede abgeschlossene Gesprächsrunde als Erinnerung."));
      assert.ok(container.textContent.includes("Supersession-Modus"));
      assert.ok(container.textContent.includes("Lexikalischer Suchzweig"));
      assert.ok(container.textContent.includes("Automatisch (Jev)"));
      assert.ok(container.textContent.includes("Lokal BGE"));
      assert.ok(container.textContent.includes("Eigener HTTP-Reranker"));

      const dtSwitch = container.querySelector('[data-setting-id="feature.decisionTrace"]').querySelector('[role="switch"]');
      dtSwitch.click();
      await flushMicrotasks();
      const toastText = container.querySelector(".pb-toast")?.textContent || "";
      assert.ok(toastText.includes("In openclaw.json gespeichert"), `Expected German RPC toast, got: ${toastText}`);

      // Models view renders German global default, German LLM tasks, and German temperaments
      container.querySelector('[data-nav-tab="models"]').click();
      assert.ok(container.textContent.includes("Standardmodell für alle Agenten"));
      assert.ok(container.textContent.includes("Merge-Entscheidungen"));
      assert.ok(container.textContent.includes("Skill-Extraktion"));
      assert.ok(container.textContent.includes("Alle übrigen Agenten"));

      // Workspaces view renders German credentials & sources
      container.querySelector('[data-nav-tab="workspaces"]').click();
      assert.ok(container.textContent.includes("OpenClaw-Standardroute"));
      assert.ok(container.textContent.includes("Umgebung (Standard)"));
      assert.ok(container.textContent.includes("kein Schlüssel nötig"));
    } finally {
      handle.dispose();
    }
  });

  it("v7.25.2 security: gates every reembedding.* action behind operator.admin (canAdmin) and routes exclusively to plur1bus.control.adminAction", async () => {
    const expectedAdminActions = [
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
    ];
    assert.equal(CONTROL_UI_ADMIN_ACTION_METHOD, "plur1bus.control.adminAction");
    // 7.27.0: the shared inference instance's actions are admin tier too; nothing else is.
    const instanceAdminActions = [
      "instance.use", "instance.add", "instance.remove", "instance.probe", "instance.egress.ack", "instance.egress.revoke",
      "instance.install", "instance.cancel", "instance.uninstall", "instance.start", "instance.stop", "instance.restart",
    ];
    assert.deepEqual([...ADMIN_CONTROL_ACTIONS].sort(), [...expectedAdminActions, ...instanceAdminActions].sort());

    const reembedBtnLabels = new Set([
      "Start dry run (Plan)",
      "Start copy & validate",
      "Resume / Validate",
      "Switch active generation",
      "Plan rollback",
    ]);

    // 1. canWrite: true, canAdmin: false -> zero re-embedding buttons across ALL lifecycle states (including expired recovery),
    //    shows localized EN & DE operator.admin notice, and keeps non-admin operator.write controls working on plur1bus.control.action.
    const nonAdminScenarios = [
      { migration: null, reembeddingConfirmed: true },
      { migration: { id: "mig-p", state: "planned", processed: 0, total: 100, targetDimensions: 768 }, reembeddingConfirmed: true },
      { migration: { id: "mig-pe", state: "planned", processed: 0, total: 100, targetDimensions: 768 }, reembeddingConfirmed: false },
      { migration: { id: "mig-r", state: "running", processed: 20, total: 100, targetDimensions: 768 }, reembeddingConfirmed: true },
      { migration: { id: "mig-re", state: "running", processed: 20, total: 100, targetDimensions: 768 }, reembeddingConfirmed: false },
      { migration: { id: "mig-v", state: "validating", processed: 100, total: 100, targetDimensions: 768 }, reembeddingConfirmed: false },
      { migration: { id: "mig-s", state: "ready_to_switch", processed: 100, total: 100, targetDimensions: 768 }, reembeddingConfirmed: true },
      { migration: { id: "mig-se", state: "ready_to_switch", processed: 100, total: 100, targetDimensions: 768 }, reembeddingConfirmed: false },
      { migration: { id: "mig-c", state: "completed", processed: 100, total: 100, targetDimensions: 768 }, reembeddingConfirmed: true },
    ];

    for (const scenario of nonAdminScenarios) {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({
        canWrite: true,
        canAdmin: false,
        statusPayload: buildRichMockPayload({
          writeMode: "all",
          reembeddingConfirmed: scenario.reembeddingConfirmed,
          migration: scenario.migration,
        }),
      });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
      try {
        await flushMicrotasks();
        const forbiddenBtns = container.querySelectorAll("button").filter((b) => reembedBtnLabels.has(b.textContent));
        assert.equal(
          forbiddenBtns.length,
          0,
          `non-admin session must not render re-embedding buttons for state=${scenario.migration?.state ?? "none"} confirmed=${scenario.reembeddingConfirmed}`,
        );
        const noticeEn = container.querySelector('[data-admin-required="true"]');
        assert.ok(noticeEn, "non-admin write session must render operator.admin notice");
        assert.ok(noticeEn.textContent.includes("operator.admin"));

        // Verify German localization of the notice
        container.querySelector('[data-lang-btn="de"]').click();
        const noticeDe = container.querySelector('[data-admin-required="true"]');
        assert.ok(noticeDe);
        assert.ok(noticeDe.textContent.includes("Erfordert Administratorrechte (operator.admin)"));
      } finally {
        handle.dispose();
      }
    }

    // Verify non-admin write session still executes embedding.profile & setting.set via plur1bus.control.action
    {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({
        canWrite: true,
        canAdmin: false,
        statusPayload: buildRichMockPayload({ writeMode: "all" }),
      });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
      try {
        await flushMicrotasks();
        const e5Card = container.querySelectorAll(".pb-card").find((c) => c.textContent.includes("E5 Multilingual Small"));
        const prepBtn = e5Card.querySelectorAll("button").find((b) => b.textContent === "Prepare target");
        assert.ok(prepBtn && !prepBtn.disabled, "Model Preparation must remain enabled for operator.write without operator.admin");
        prepBtn.click();
        await flushMicrotasks();

        container.querySelector('[data-nav-tab="features"]').click();
        const dtSwitch = container.querySelector('[data-setting-id="feature.decisionTrace"]').querySelector('[role="switch"]');
        assert.equal(dtSwitch.disabled, false);
        dtSwitch.click();
        await flushMicrotasks();

        assert.ok(mock.rpcCalls.some((c) => c.method === CONTROL_UI_ACTION_METHOD && c.params?.action === "embedding.profile"));
        assert.ok(mock.rpcCalls.some((c) => c.method === CONTROL_UI_ACTION_METHOD && c.params?.action === "setting.set"));
        assert.equal(mock.rpcCalls.some((c) => c.method === CONTROL_UI_ADMIN_ACTION_METHOD), false);
      } finally {
        handle.dispose();
      }
    }

    // 2. Client-side runAction guard: if canAdmin drops to false before click, refuse with localized adminRequired toast & zero RPCs
    for (const [lang, expectedText] of [
      ["en", "operator.admin"],
      ["de", "Administratorrechte (operator.admin)"],
    ]) {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({
        canWrite: true,
        canAdmin: true,
        statusPayload: buildRichMockPayload({ writeMode: "all", language: lang, migration: null }),
      });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
      try {
        await flushMicrotasks();
        const planBtn = container.querySelectorAll("button").find((b) => b.textContent.includes("Plan"));
        assert.ok(planBtn);
        // Simulate live permission downgrade before click
        mock.host.connection.canAdmin = false;
        planBtn.click();
        await flushMicrotasks();

        assert.equal(mock.rpcCalls.some((c) => c.method === CONTROL_UI_ADMIN_ACTION_METHOD), false, "must not call adminAction when !canAdmin");
        assert.equal(mock.rpcCalls.some((c) => c.method === CONTROL_UI_ACTION_METHOD), false, "must not fall back to control.action when !canAdmin");
        const toast = container.querySelector(".pb-toast");
        assert.ok(toast, "must display error toast on refused admin action");
        assert.equal(toast.classList.contains("is-danger"), true, "refused admin action toast must use is-danger tone");
        assert.ok(toast.textContent.includes(expectedText), `expected "${expectedText}" in toast, got: ${toast.textContent}`);
      } finally {
        handle.dispose();
      }
    }

    // 3. canWrite: true, canAdmin: true, writeMode: "all" -> all 5 reembedding.* actions call plur1bus.control.adminAction (NEVER plur1bus.control.action)
    const adminFlows = [
      { action: "reembedding.plan", migration: null, btnText: "Start dry run (Plan)", confirm: false },
      { action: "reembedding.apply", migration: { id: "mig-apply", state: "planned", processed: 0, total: 100, targetDimensions: 768 }, btnText: "Start copy & validate", confirm: false },
      { action: "reembedding.resume", migration: { id: "mig-resume", state: "running", processed: 50, total: 100, targetDimensions: 768 }, btnText: "Resume / Validate", confirm: false },
      { action: "reembedding.switch", migration: { id: "mig-switch", state: "ready_to_switch", processed: 100, total: 100, targetDimensions: 768 }, btnText: "Switch active generation", confirm: true },
      { action: "reembedding.rollback", migration: { id: "mig-rollback", state: "completed", processed: 100, total: 100, targetDimensions: 768 }, btnText: "Plan rollback", confirm: true },
    ];

    for (const flow of adminFlows) {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({
        canWrite: true,
        canAdmin: true,
        statusPayload: buildRichMockPayload({
          writeMode: "all",
          reembeddingConfirmed: true,
          migration: flow.migration,
        }),
      });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
      try {
        await flushMicrotasks();
        assert.equal(container.querySelector('[data-admin-required="true"]'), null, "admin session must not show admin-required warning");
        const btn = container.querySelectorAll("button").find((b) => b.textContent === flow.btnText);
        assert.ok(btn && !btn.disabled, `expected enabled "${flow.btnText}" button for ${flow.action}`);
        btn.click();
        if (flow.confirm) {
          const confirmBtn = container.querySelector('[role="dialog"]').querySelectorAll("button").find((b) => b.textContent === "Confirm");
          assert.ok(confirmBtn, `expected confirmation dialog for ${flow.action}`);
          confirmBtn.click();
        }
        await flushMicrotasks();

        const adminCall = mock.rpcCalls.find((c) => c.method === CONTROL_UI_ADMIN_ACTION_METHOD && c.params?.action === flow.action);
        assert.ok(adminCall, `${flow.action} must invoke ${CONTROL_UI_ADMIN_ACTION_METHOD}`);
        assert.equal(
          mock.rpcCalls.some((c) => c.method === CONTROL_UI_ACTION_METHOD),
          false,
          `${flow.action} must NEVER invoke ${CONTROL_UI_ACTION_METHOD}`,
        );
      } finally {
        handle.dispose();
      }
    }

    // 4. Even with canAdmin: true, writeMode !== "all" keeps re-embedding controls locked
    for (const mode of ["off", "reranker"]) {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({
        canWrite: true,
        canAdmin: true,
        statusPayload: buildRichMockPayload({ writeMode: mode, migration: null }),
      });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
      try {
        await flushMicrotasks();
        const btns = container.querySelectorAll("button").filter((b) => reembedBtnLabels.has(b.textContent));
        assert.equal(btns.length, 0, `writeMode="${mode}" must hide re-embedding buttons even when canAdmin=true`);
        assert.equal(container.querySelector('[data-admin-required="true"]'), null);
      } finally {
        handle.dispose();
      }
    }
  });
});

describe("v7.25.4: guarded switches and the custom reranker endpoint need operator.admin", () => {
  const GUARDED = "recall.contextWeighting.groupSafety";
  const PLAIN = "recall.supersession.mode";

  it("classifies actions like the server does", () => {
    const catalog = describeDashboardSettingsCatalog();
    assert.equal(isAdminControlAction("setting.set", { setting: GUARDED, value: "false" }, catalog), true);
    assert.equal(isAdminControlAction("setting.set", { setting: PLAIN, value: "on" }, catalog), false);
    assert.equal(isAdminControlAction("setting.set", { setting: GUARDED }, []), false, "without a catalog the server still decides");
    assert.equal(isAdminControlAction("reranker.set", { choice: "remote", baseUrl: "https://r.example" }, catalog), true);
    assert.equal(isAdminControlAction("reranker.set", { choice: "cohere" }, catalog), false);
    assert.equal(isAdminControlAction("reembedding.plan", {}, catalog), true);
  });

  const mountFeatures = async ({ canAdmin }) => {
    const { doc } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const mock = createMockHost({ canWrite: true, canAdmin, statusPayload: buildRichMockPayload({ writeMode: "all" }) });
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "features" } });
    await flushMicrotasks();
    return { container, mock, handle };
  };

  it("locks a guarded switch for a write-only session, with a bilingual hint source, and sends no RPC", async () => {
    const { container, mock, handle } = await mountFeatures({ canAdmin: false });
    try {
      const row = container.querySelector(`[data-setting-id="${GUARDED}"]`);
      assert.ok(row, "guarded row is listed");
      const toggle = row.querySelector('[role="switch"]');
      assert.ok(toggle.disabled || toggle.getAttribute("aria-disabled") === "true", "locked without operator.admin");
      toggle.click();
      await flushMicrotasks();
      assert.equal(mock.rpcCalls.some((c) => c.params?.action === "setting.set"), false);
      assert.ok(row.querySelector('[data-admin-required="true"]'), "the row says why");
      const plain = container.querySelector(`[data-setting-id="${PLAIN}"]`);
      assert.ok(plain, "a normal setting stays");
      assert.equal(plain.querySelector('[data-admin-required="true"]'), null);
    } finally {
      handle.dispose();
    }
  });

  it("sends a guarded switch through plur1bus.control.adminAction for an admin session", async () => {
    const { container, mock, handle } = await mountFeatures({ canAdmin: true });
    try {
      const row = container.querySelector(`[data-setting-id="${GUARDED}"]`);
      const toggle = row.querySelector('[role="switch"]');
      assert.equal(row.querySelector('[data-admin-required="true"]'), null);
      toggle.click();
      await flushMicrotasks();
      const call = mock.rpcCalls.find((c) => c.params?.action === "setting.set");
      assert.equal(call.method, CONTROL_UI_ADMIN_ACTION_METHOD);
      assert.deepEqual(call.params.payload, { setting: GUARDED, value: "false" });
      assert.equal(mock.rpcCalls.some((c) => c.method === CONTROL_UI_ACTION_METHOD && c.params?.action === "setting.set"), false);
    } finally {
      handle.dispose();
    }
  });

  it("keeps the base URL field and the remote switch for admins only, and says so in German too", async () => {
    for (const [canAdmin, lang] of [[false, "en"], [false, "de"], [true, "en"]]) {
      const { doc } = createFakeDom();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const mock = createMockHost({ canWrite: true, canAdmin, statusPayload: buildRichMockPayload({ writeMode: "all", language: lang }) });
      const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "features" } });
      try {
        await flushMicrotasks();
        const urlInputs = container.querySelectorAll("input").filter((input) => /rerank\.example/.test(input.getAttribute?.("placeholder") || input.placeholder || ""));
        assert.equal(urlInputs.length, canAdmin ? 1 : 0, `base URL field for canAdmin=${canAdmin}`);
        const notes = container.querySelectorAll('[data-admin-required="true"]').map((node) => node.textContent);
        if (!canAdmin) {
          assert.ok(notes.some((text) => lang === "de" ? /Administratorrechte \(operator\.admin\)/.test(text) : /administrator permissions \(operator\.admin\)/i.test(text)), `hint in ${lang}: ${notes.join("|")}`);
        }
      } finally {
        handle.dispose();
      }
    }
  });
});
