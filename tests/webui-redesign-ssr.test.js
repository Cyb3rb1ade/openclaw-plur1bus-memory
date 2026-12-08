import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";

import {
  CONTROL_UI_ACTION_METHOD,
  CONTROL_UI_GATEWAY_METHOD,
  CONTROL_UI_JEV_KEY_METHOD,
  CONTROL_UI_PATH,
  createControlUiHttpHandler,
  registerControlUiRuntime,
} from "../lib/setup/control-ui-plugin-runtime.js";
import {
  EMBEDDING_PREPARATION_CATALOG,
  RERANKER_CHOICES,
  createFormTokenStore,
} from "../lib/setup/control-ui-write.js";
import { DASHBOARD_SETTINGS } from "../lib/dashboard-settings.js";
import { FEATURE_CARD_DEFINITIONS, buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { renderBadge } from "../lib/setup/control-ui/format.js";
import { renderSettingRow, renderSupersessionRecall } from "../lib/setup/control-ui/views.js";

function collectingResponse() {
  const headers = new Map();
  return {
    statusCode: 0,
    body: "",
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
    getHeader(name) { return headers.get(String(name).toLowerCase()); },
    end(body = "") { this.body = String(body); },
  };
}

describe("2026 WebUI Redesign: Gateway RPC contracts", () => {
  it("plur1bus.control.status returns pure status + full controlUi metadata and stays sole RPC in read-only mode", async () => {
    const methods = [];
    const projection = buildControlPlaneProjection({
      config: resolveEffectiveConfig({}),
      capabilities: { reranker: true },
    });
    registerControlUiRuntime({
      api: {
        registerGatewayMethod: (...args) => methods.push(args),
        registerHttpRoute() {},
        registerControlUiDescriptor() {},
        logger: { warn() {} },
      },
      getProjection: async () => projection,
    });

    assert.equal(methods.length, 1, "read-only mode registers only plur1bus.control.status");
    assert.equal(methods[0][0], CONTROL_UI_GATEWAY_METHOD);
    assert.deepEqual(methods[0][2], { scope: "operator.read" });

    const responses = [];
    await methods[0][1]({ params: {}, respond: (...args) => responses.push(args) });
    assert.equal(responses.length, 1);
    assert.equal(responses[0][0], true);
    const payload = responses[0][1];
    assert.deepEqual(payload.status, projection);
    assert.equal(payload.controlUi.writeMode, "off");
    assert.equal(payload.controlUi.compaction, null);
    assert.equal(payload.controlUi.settingsCatalog.length, DASHBOARD_SETTINGS.length);
    assert.equal(payload.controlUi.featureCards.length, FEATURE_CARD_DEFINITIONS.length);
    assert.equal(payload.controlUi.rerankerChoices.length, RERANKER_CHOICES.length);
    assert.equal(payload.controlUi.embeddingProfiles.length, EMBEDDING_PREPARATION_CATALOG.length);
    assert.equal(payload.controlUi.embeddingProfiles.length, 18);
  });

  it("plur1bus.control.action registers only when writable, enforces allowlist, schema, mode gating, and error redaction", async () => {
    const calls = [];
    const registerFor = (mode, applyActionImpl) => {
      const methods = new Map();
      registerControlUiRuntime({
        api: {
          registerGatewayMethod: (name, handler, meta) => methods.set(name, { handler, meta }),
          registerHttpRoute() {},
          registerControlUiDescriptor() {},
          logger: { warn() {} },
        },
        getProjection: async () => ({
          schemaVersion: 2,
          reembeddingWorkflow: { migration: { id: "mig-1", state: "planned" } },
        }),
        write: {
          mode,
          tokens: createFormTokenStore(),
          rerankerKeyStatus: () => ({ cohere: true, jina: false, voyage: true, remote: true }),
          hasReembeddingConfirmation: (id) => id === "mig-1",
          compactionStatus: () => ({ active: null, byPartition: {} }),
          applyAction: applyActionImpl,
        },
      });
      return methods;
    };

    const rerankerMethods = registerFor("reranker", async (req) => {
      calls.push(req);
      return { ok: true, code: "reranker_switched" };
    });
    assert.ok(rerankerMethods.has(CONTROL_UI_ACTION_METHOD));
    assert.equal(rerankerMethods.has(CONTROL_UI_JEV_KEY_METHOD), false);
    assert.deepEqual(rerankerMethods.get(CONTROL_UI_ACTION_METHOD).meta, { scope: "operator.write" });

    const invoke = async (methods, params) => {
      let out;
      await methods.get(CONTROL_UI_ACTION_METHOD).handler({
        params,
        respond: (ok, body, err) => { out = { ok, body, err }; },
      });
      return out;
    };

    // Mode gating in reranker mode
    const deniedMode = await invoke(rerankerMethods, { action: "setting.set", payload: { setting: "recall.maxResults", value: 10 } });
    assert.equal(deniedMode.body.ok, false);
    assert.equal(deniedMode.body.code, "denied_mode");
    assert.equal(calls.length, 0);

    // Allowed action in reranker mode
    const okReranker = await invoke(rerankerMethods, { action: "reranker.set", payload: { choice: "local-jina" } });
    assert.equal(okReranker.body.ok, true);
    assert.equal(okReranker.body.code, "reranker_switched");
    assert.equal(typeof okReranker.body.message, "string");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].form.get("choice"), "local-jina");

    // Full mode checks: strict validation & secret-safe redaction
    const allMethods = registerFor("all", async (req) => {
      if (req.action === "capture.jevKey.save") throw new Error("boom sk-secret-must-never-leak");
      calls.push(req);
      return { ok: true, code: "embedding_profile_switched" };
    });
    assert.ok(allMethods.has(CONTROL_UI_JEV_KEY_METHOD));

    // Check status metadata includes rerankerKeys and reembeddingConfirmed
    let statusRes;
    await allMethods.get(CONTROL_UI_GATEWAY_METHOD).handler({
      params: {},
      respond: (_ok, body) => { statusRes = body; },
    });
    assert.deepEqual(statusRes.controlUi.rerankerKeys, { cohere: true, jina: false, voyage: true, remote: true });
    assert.equal(statusRes.controlUi.reembeddingConfirmed, true);

    // Unknown action
    assert.equal((await invoke(allMethods, { action: "shell.exec" })).body.code, "denied_action");
    // Extra top-level key
    assert.equal((await invoke(allMethods, { action: "setting.set", extra: 1 })).body.code, "denied_value");
    // Prototype pollution key in payload
    const badProto = Object.defineProperty({}, "__proto__", { value: "x", enumerable: true });
    assert.equal((await invoke(allMethods, { action: "setting.set", payload: badProto })).body.code, "denied_value");
    assert.equal((await invoke(allMethods, { action: "setting.set", payload: { constructor: "x" } })).body.code, "denied_value");
    assert.equal((await invoke(allMethods, { action: "setting.set", payload: { prototype: "x" } })).body.code, "denied_value");
    // >16 payload keys
    const tooMany = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]));
    assert.equal((await invoke(allMethods, { action: "setting.set", payload: tooMany })).body.code, "denied_value");
    // Non-primitive payload value
    assert.equal((await invoke(allMethods, { action: "setting.set", payload: { value: { nested: 1 } } })).body.code, "denied_value");
    assert.equal((await invoke(allMethods, { action: "setting.set", payload: { value: NaN } })).body.code, "denied_value");
    // String > 1024 chars
    assert.equal((await invoke(allMethods, { action: "setting.set", payload: { value: "a".repeat(1025) } })).body.code, "denied_value");

    // Boolean accept_license converts cleanly to "yes"
    const okEmbed = await invoke(allMethods, { action: "embedding.profile", payload: { profile: "jina-v5-nano-768", accept_license: true } });
    assert.equal(okEmbed.body.ok, true);
    assert.equal(calls.at(-1).form.get("accept_license"), "yes");

    // Thrown error never leaks secrets
    const failed = await invoke(allMethods, { action: "capture.jevKey.save", payload: { api_key: "sk-secret-must-never-leak" } });
    assert.equal(failed.body.ok, false);
    assert.equal(failed.body.code, "failed");
    assert.doesNotMatch(JSON.stringify(failed), /sk-secret-must-never-leak|boom/);
  });
});

describe("2026 WebUI Redesign: SSR bug fixes and visual workspace", () => {
  it("renderBadge honors its explicit 2nd label argument", () => {
    assert.equal(renderBadge("pending_review", "pending"), '<span class="badge badge-pending_review">pending</span>');
    assert.equal(renderBadge("activation_partial", "partially applied"), '<span class="badge badge-activation_partial">partially applied</span>');
    assert.equal(renderBadge("ready"), '<span class="badge badge-ready">ready</span>');
  });

  it("renderSupersessionRecall guards null/NaN metrics and invalid cursor dates without throwing", () => {
    const html = renderSupersessionRecall({
      total: { recalls: 4, avgMs: null, maxMs: undefined, timeouts: 0, timeoutRate: NaN, marked: 1, plannedMarked: 2, inserted: 0, plannedInserted: 1 },
      byAgent: [{
        agentId: "main",
        recalls: 4,
        avgMs: undefined,
        maxMs: null,
        timeouts: 0,
        timeoutRate: null,
        marked: 1,
        plannedMarked: 2,
        inserted: 0,
        plannedInserted: 1,
        backfill: { checkedRows: 5, eligibleRows: 2, enabled: false, callsToday: 1, cursorAt: "not-a-valid-date", done: false, openFailures: 0, finalFailures: 0 },
      }],
    });
    assert.match(html, /Supersession since gateway start/);
    assert.doesNotMatch(html, /NaN|undefined/);
  });

  it("renderSettingRow guards null range values, applies dynamic units, and uses step='any' for floats", () => {
    const write = { mode: "all", token: "tok" };
    const nullRange = renderSettingRow({
      id: "recall.supersession.timeoutMs",
      label: "Timeout",
      type: "number",
      range: true,
      min: 10,
      max: 2000,
      integer: true,
      unit: "ms",
      value: null,
    }, write);
    assert.doesNotMatch(nullRange, /NaN/);
    assert.match(nullRange, /value="10"/);
    assert.match(nullRange, /Running now: not set/);

    const floatSetting = renderSettingRow({
      id: "gc.minMemoryStrength",
      label: "Min memory strength",
      type: "number",
      min: 0,
      max: 1,
      integer: false,
      unit: "",
      value: 0.25,
    }, write);
    assert.match(floatSetting, /step="any"/);
    assert.match(floatSetting, /value="0\.25"/);
    assert.doesNotMatch(floatSetting, /ms/);

    const mbRange = renderSettingRow({
      id: "gc.maxDbSizeMb",
      label: "Max DB size",
      type: "number",
      range: true,
      min: 50,
      max: 5000,
      integer: true,
      unit: "MB",
      value: 512,
    }, write);
    assert.match(mbRange, /data-unit="MB"/);
    assert.match(mbRange, /<output[^>]*>512 MB<\/output>/);
  });

  it("renders 2026 workspace shell, 18 embedding targets with Jina license checkbox, advanced drawers, GC metrics, and Compact partition guard", async () => {
    const projection = buildControlPlaneProjection({
      config: resolveEffectiveConfig({ gc: { maxMemoryCount: 40000, minMemoryStrength: 0.2, maxDbSizeMb: 2048 } }),
      capabilities: { reranker: true },
      health: {
        status: "ready",
        observedAt: 10_000,
        namespaces: [],
        cards: {
          byAgent: [{ id: "main", cards: 15 }],
          byWorkspace: [],
          byUser: [{ id: "main.telegram.default", cards: 0 }],
          byPrimaryAgent: [{ id: "main", cards: 15 }],
        },
        storage: { bytes: 8_192, complete: true },
        lastError: null,
      },
      gcReport: {
        runs: 2,
        lastRun: {
          at: 9_000,
          totalArchived: 4,
          totalSkipped: 1,
          agents: [{ agentId: "main", memoryCount: 15, dbSizeMb: 42.5, archived: 4, ok: true }],
        },
      },
      modelPreparation: {
        state: "ready",
        profileId: "jina-v5-nano-768",
        model: "jinaai/jina-embeddings-v5-text-nano-retrieval",
        revision: "ac5d898c8d382b17167c33e5c8af644a3519b47d",
        dimensions: 768,
        license: "CC-BY-NC-4.0",
        commercialUse: false,
        targetFingerprintId: `embedding:v1:sha256:${"a".repeat(64)}`,
      },
      reembedding: {
        id: "reembed-1",
        state: "validating",
        processed: 15,
        total: 15,
        targetDimensions: 768,
        targetFingerprint: `embedding:v1:sha256:${"a".repeat(64)}`,
        failureCode: "target_probe_timeout",
      },
      reminderDecision: {
        writable: true,
        supported: true,
        enabled: true,
        mode: "auto",
        route: "local",
        selectedModel: "d1-2b",
        threads: undefined,
        models: [
          { id: "d1-2b", label: "d1-2B", state: "downloading", bytesCompleted: 500, bytesTotal: 1000, requiresLicense: true, license: "LFM Open License v1.0" },
        ],
      },
    });

    // Inject an unsafe partition id, verified dimension profile, and active validating migration
    projection.memoryHealth.cards.byAgent.push({ id: "../evil", cards: 2 });
    projection.embeddingDimensionProfiles = [{
      id: "local-e5",
      provider: "local-transformers",
      model: "intfloat/multilingual-e5-small",
      mode: "fixed",
      defaultDimensions: 384,
      minDimensions: 384,
      maxDimensions: 384,
      presets: [384],
      current: true,
      selectedDimensions: 384,
    }];
    projection.reembeddingWorkflow = {
      mutationSurface: "operator_admin",
      migration: {
        id: "reembed-1",
        state: "validating",
        processed: 15,
        total: 15,
        targetDimensions: 768,
        targetFingerprint: `embedding:v1:sha256:${"a".repeat(64)}`,
        failureCode: "target_probe_timeout",
      },
      steps: [{ id: "validate", label: "Validate target", state: "current" }],
    };

    const handler = createControlUiHttpHandler({
      getProjection: async () => projection,
      now: () => 12_000,
      write: {
        mode: "all",
        tokens: createFormTokenStore(),
        rerankerKeyStatus: () => ({ cohere: true, jina: false, voyage: true, remote: true }),
        hasReembeddingConfirmation: () => true,
        compactionStatus: () => ({ active: null, byPartition: {} }),
        applyAction: async () => ({ ok: true, code: "setting_saved" }),
      },
    });
    const res = collectingResponse();
    await handler({ method: "GET", url: CONTROL_UI_PATH, headers: { host: "127.0.0.1:18789" } }, res);
    const html = res.body;

    // App-shell & CSS guarantees
    assert.match(html, /class="kpi-strip"/);
    assert.match(html, /class="workspace-tabs"/);
    assert.match(html, /scroll-margin-top:/);
    assert.match(html, /:root\[data-theme-mode="light"\]/);
    assert.match(html, /\.setting-field \{ position: relative;/);
    assert.match(html, /\.setting-field select\.sr-only-select, \.sr-only-select \{[^}]*width: 1px; max-width: 1px;/);
    assert.match(html, /<details class="adv-drawer"/);
    assert.doesNotMatch(html, /<meta http-equiv="refresh"/, "writable mode uses smart JS auto-refresh, not meta refresh");

    // Exact DASHBOARD_SETTINGS count parity
    const settingForms = html.match(/name="action" value="setting\.set"/g) || [];
    assert.equal(settingForms.length, DASHBOARD_SETTINGS.length);

    // Compact button guarded by isPartitionId
    assert.match(html, /name="partition" value="main"/);
    assert.doesNotMatch(html, /name="partition" value="\.\.\/evil"/);

    // Operations renders minMemoryStrength, maxDbSizeMb, dbSizeMb
    assert.match(html, /gc\.minMemoryStrength/);
    assert.match(html, /gc\.maxDbSizeMb/);
    assert.match(html, /42\.5 MB/);

    // Embedding Dimension Planner selects are disabled
    assert.match(html, /<select id="dimension-[^"]+" disabled aria-label="Dimensions for /);

    // All 18 pinned embedding profiles + explicit required checkbox for Jina (no hidden auto-accept!)
    for (const target of EMBEDDING_PREPARATION_CATALOG) {
      assert.ok(html.includes(`value="${target.profile}"`), `missing profile ${target.profile}`);
    }
    assert.match(html, /type="checkbox" name="accept_license" value="yes" required/);
    assert.doesNotMatch(html, /type="hidden" name="accept_license"/);

    // Re-embedding workflow: failureCode displayed, resume shown for validating, switch NOT shown for validating
    assert.match(html, /target_probe_timeout/);
    assert.match(html, /value="reembedding\.resume"/);
    assert.doesNotMatch(html, /value="reembedding\.switch"/);

    // Reminder-Erkennung: table-wrap, aria-labelledby, no "—" in threads input, progress bar
    assert.match(html, /id="reminder-decision" aria-labelledby="reminder-decision-title"/);
    assert.match(html, /<div class="table-wrap"><table><thead><tr><th scope="col">Modell<\/th>/);
    assert.doesNotMatch(html, /name="threads"[^>]*value="—"/);
    assert.match(html, /<progress aria-label="Download progress" value="500" max="1000"/);

    // Reranker shows all 7 choices and remote protocol options
    assert.match(html, /name="choice" value="remote"/);
    assert.match(html, /<option value="tei">tei<\/option>/);
    assert.match(html, /name="choice" value="voyage"/);
    assert.doesNotMatch(html, /name="choice" value="jina"/, "jina key is false so switch button is withheld");
  });

  it("shows expired-confirmation recovery on planned migration and rollback action on completed migration", async () => {
    const renderMigration = async (state, confirmed) => {
      const handler = createControlUiHttpHandler({
        getProjection: async () => ({
          schemaVersion: 2,
          modelPreparation: { state: "ready", profileId: "jina-v5-nano-768", targetFingerprintId: `embedding:v1:sha256:${"b".repeat(64)}` },
          reembeddingWorkflow: {
            mutationSurface: "operator_admin",
            migration: { id: "mig-99", state, processed: 10, total: 10 },
            steps: [],
          },
        }),
        write: {
          mode: "all",
          tokens: createFormTokenStore(),
          hasReembeddingConfirmation: () => confirmed,
          applyAction: async () => ({ ok: true, code: "reembedding_planned" }),
        },
      });
      const res = collectingResponse();
      await handler({ method: "GET", url: CONTROL_UI_PATH, headers: { host: "127.0.0.1:18789" } }, res);
      return res.body;
    };

    const expired = await renderMigration("planned", false);
    assert.match(expired, /Confirmation token expired/i);
    assert.match(expired, /value="reembedding\.plan"/);
    assert.doesNotMatch(expired, /value="reembedding\.apply"/);

    for (const activeState of ["running", "validating", "ready_to_switch"]) {
      const expiredActive = await renderMigration(activeState, false);
      assert.match(expiredActive, /Confirmation token expired/i, `${activeState} expired notice`);
      assert.match(expiredActive, /value="reembedding\.plan"/, `${activeState} recovery plan action`);
      assert.doesNotMatch(expiredActive, /value="reembedding\.(resume|switch)"/, `${activeState} withholds broken button`);
    }

    const readyToSwitch = await renderMigration("ready_to_switch", true);
    assert.match(readyToSwitch, /value="reembedding\.switch"/);

    const completed = await renderMigration("completed", false);
    assert.match(completed, /value="reembedding\.rollback"/);
  });

  it("client script handles host theme sync + Jev key in one listener, scopes credentialUnavailable, and preserves query params", async () => {
    const handler = createControlUiHttpHandler({
      getProjection: async () => buildControlPlaneProjection({ config: resolveEffectiveConfig({}) }),
      write: {
        mode: "all",
        tokens: createFormTokenStore(),
        applyAction: async () => ({ ok: true, code: "setting_saved" }),
      },
    });
    const res = collectingResponse();
    await handler({ method: "GET", url: CONTROL_UI_PATH, headers: { host: "127.0.0.1:18789" } }, res);
    const scriptSrc = res.body.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
    assert.ok(scriptSrc);

    const listeners = {};
    const messages = [];
    const navigation = [];
    const setAttrs = [];
    const setProps = [];
    const status = { textContent: "" };
    const compactBtn = { disabled: true, addEventListener() {} };
    let jevClick;
    const jevBtn = { disabled: true, addEventListener: (ev, fn) => { if (ev === "click") jevClick = fn; } };
    const compactForm = {
      getAttribute: (n) => (n === "data-action" ? "compaction.start" : CONTROL_UI_PATH),
      querySelector: () => null,
      querySelectorAll: () => [compactBtn],
      addEventListener() {},
    };
    const jevForm = {
      getAttribute: (n) => (n === "data-action" ? "capture.jevKey.save" : CONTROL_UI_PATH),
      querySelector: () => null,
      querySelectorAll: () => [jevBtn],
      addEventListener() {},
    };
    const parent = { postMessage: (msg, origin) => messages.push({ msg, origin }) };
    const timers = [];
    runInNewContext(scriptSrc, {
      document: {
        documentElement: {
          setAttribute: (k, v) => setAttrs.push([k, v]),
          style: { setProperty: (k, v) => setProps.push([k, v]) },
        },
        getElementById: (id) => (id === "jev-key-bridge-status" ? status : null),
        querySelectorAll: () => [compactForm, jevForm],
      },
      window: {
        parent,
        location: { origin: "http://127.0.0.1:18789", search: "?tab=features&q=recall", replace: (url) => navigation.push(url) },
        addEventListener: (event, fn) => {
          assert.equal(listeners[event], undefined, `must register only ONE ${event} listener`);
          listeners[event] = fn;
        },
      },
      URLSearchParams,
      FormData: class { *[Symbol.iterator]() { yield ["action", "capture.jevKey.save"]; yield ["api_key", "k"]; yield ["form_token", "t"]; } },
      fetch: async () => {},
      console,
      setTimeout: (fn) => { timers.push(fn); return timers.length; },
      clearTimeout() {},
    });

    // Host theme sync works on the single unified message listener
    listeners.message({
      source: parent,
      origin: "http://127.0.0.1:18789",
      data: {
        type: "openclaw:widget-theme",
        mode: "light",
        tokens: { "--bg": "#ffffff", "--accent": "rgb(200, 50, 40)", "--evil": "#000", "--card": "url(javascript:alert(1))" },
      },
    });
    assert.deepEqual(setAttrs, [["data-theme-mode", "light"]]);
    assert.deepEqual(setProps, [["--bg", "#ffffff"], ["--accent", "rgb(200, 50, 40)"]]);

    // Timeout triggers credentialUnavailable -> ONLY jevBtn is re-enabled, compactBtn stays disabled!
    timers[0]();
    assert.equal(jevBtn.disabled, false);
    assert.equal(compactBtn.disabled, true, "credentialUnavailable must NEVER re-enable non-Jev buttons");

    // Ready + save result preserves ?tab=features&q=recall
    const requestId = messages[0].msg.requestId;
    listeners.message({ source: parent, origin: "http://127.0.0.1:18789", data: { type: "plur1bus-jev-key-result", requestId, code: "ready" } });
    assert.match(status.textContent, /Key editing is available/);
    jevClick({ preventDefault() {} });
    listeners.message({ source: parent, origin: "http://127.0.0.1:18789", data: { type: "plur1bus-jev-key-result", requestId, code: "jev_key_saved" } });
    assert.deepEqual(navigation, [`${CONTROL_UI_PATH}?tab=features&q=recall&result=jev_key_saved`]);
  });
});
