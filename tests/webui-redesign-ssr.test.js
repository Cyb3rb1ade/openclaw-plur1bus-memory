import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";

import {
  CONTROL_UI_ACTION_METHOD,
  CONTROL_UI_ADMIN_ACTION_METHOD,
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
    assert.equal(rerankerMethods.has(CONTROL_UI_ADMIN_ACTION_METHOD), false, "adminAction must NOT register in reranker mode");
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

  it("isolates all 5 reembedding.* actions exclusively behind operator.admin (plur1bus.control.adminAction)", async () => {
    const calls = [];
    const registerFor = (mode) => {
      const methods = new Map();
      registerControlUiRuntime({
        api: {
          registerGatewayMethod: (name, handler, meta) => methods.set(name, { handler, meta }),
          registerHttpRoute() {},
          registerControlUiDescriptor() {},
          logger: { warn() {} },
        },
        getProjection: async () => ({ schemaVersion: 2 }),
        write: mode === "off"
          ? null
          : {
              mode,
              tokens: createFormTokenStore(),
              applyAction: async (req) => {
                if (req.form.get("migration") === "boom") throw new Error("secret-admin-error-leak");
                calls.push(req);
                return { ok: true, code: "reembedding_planned" };
              },
            },
      });
      return methods;
    };

    const callMethod = async (methods, methodName, params) => {
      let out;
      await methods.get(methodName).handler({
        params,
        respond: (ok, body, err) => { out = { ok, body, err }; },
      });
      return out;
    };

    assert.equal(CONTROL_UI_ADMIN_ACTION_METHOD, "plur1bus.control.adminAction");

    // Never registered in read-only or reranker-only mode
    assert.equal(registerFor("off").has(CONTROL_UI_ADMIN_ACTION_METHOD), false);
    assert.equal(registerFor("reranker").has(CONTROL_UI_ADMIN_ACTION_METHOD), false);

    // Registered strictly with operator.admin scope in mode === "all"
    const allMethods = registerFor("all");
    assert.ok(allMethods.has(CONTROL_UI_ADMIN_ACTION_METHOD));
    assert.deepEqual(allMethods.get(CONTROL_UI_ADMIN_ACTION_METHOD).meta, { scope: "operator.admin" });
    assert.deepEqual(allMethods.get(CONTROL_UI_ACTION_METHOD).meta, { scope: "operator.write" });

    // operator.write RPC MUST reject all 5 reembedding.* actions
    const adminActions = [
      "reembedding.plan",
      "reembedding.apply",
      "reembedding.resume",
      "reembedding.switch",
      "reembedding.rollback",
    ];
    for (const action of adminActions) {
      const denied = await callMethod(allMethods, CONTROL_UI_ACTION_METHOD, { action, payload: { migration: "mig-1" } });
      assert.equal(denied.body.ok, false, `operator.write must reject ${action}`);
      assert.equal(denied.body.code, "denied_action", `operator.write must return denied_action for ${action}`);
    }
    assert.equal(calls.length, 0, "no reembedding action may reach write.applyAction via operator.write");

    // operator.admin RPC MUST reject non-reembedding actions
    for (const nonAdminAction of ["setting.set", "reranker.set", "capture.jevKey.save", "compaction.start", "embedding.profile"]) {
      const denied = await callMethod(allMethods, CONTROL_UI_ADMIN_ACTION_METHOD, { action: nonAdminAction });
      assert.equal(denied.body.ok, false, `operator.admin must reject ${nonAdminAction}`);
      assert.equal(denied.body.code, "denied_action", `operator.admin must return denied_action for ${nonAdminAction}`);
    }
    assert.equal(calls.length, 0);

    // operator.admin RPC executes all 5 valid reembedding.* actions
    for (const action of adminActions) {
      const ok = await callMethod(allMethods, CONTROL_UI_ADMIN_ACTION_METHOD, { action, payload: { migration: "mig-42" } });
      assert.equal(ok.body.ok, true, `operator.admin executes ${action}`);
      assert.equal(ok.body.code, "reembedding_planned");
    }
    assert.equal(calls.length, 5);
    assert.equal(calls[4].action, "reembedding.rollback");
    assert.equal(calls[4].form.get("migration"), "mig-42");

    // Strict payload validation and secret-safe error redaction apply to adminAction too
    assert.equal((await callMethod(allMethods, CONTROL_UI_ADMIN_ACTION_METHOD, { action: "reembedding.plan", extra: 1 })).body.code, "denied_value");
    assert.equal((await callMethod(allMethods, CONTROL_UI_ADMIN_ACTION_METHOD, { action: "reembedding.apply", payload: { constructor: "x" } })).body.code, "denied_value");
    const errRes = await callMethod(allMethods, CONTROL_UI_ADMIN_ACTION_METHOD, { action: "reembedding.apply", payload: { migration: "boom" } });
    assert.equal(errRes.body.ok, false);
    assert.equal(errRes.body.code, "failed");
    assert.doesNotMatch(JSON.stringify(errRes), /secret-admin-error-leak/);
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
    // 7.25.4: guarded switches need operator.admin; the HTTP page has no admin scope and renders them locked, without a form.
    // A fixed setting has only one allowed value and no form either.
    assert.equal(settingForms.length, DASHBOARD_SETTINGS.filter((setting) => setting.guarded !== true && setting.fixed !== true).length);
    assert.ok(DASHBOARD_SETTINGS.some((setting) => setting.guarded === true));
    assert.match(html, /class="setting-row is-guarded"/);
    assert.match(html, /Needs operator\.admin[^<]*Braucht operator\.admin/);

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

    // Re-embedding workflow: failureCode displayed; the steps need operator.admin and are not rendered on the HTTP page (7.25.4)
    assert.match(html, /target_probe_timeout/);
    assert.doesNotMatch(html, /value="reembedding\./);

    // Reminder-Erkennung: table-wrap, aria-labelledby, no "—" in threads input, progress bar
    assert.match(html, /id="reminder-decision" aria-labelledby="reminder-decision-title"/);
    assert.match(html, /<div class="table-wrap"><table><thead><tr><th scope="col">Modell<\/th>/);
    assert.doesNotMatch(html, /name="threads"[^>]*value="—"/);
    assert.match(html, /<progress aria-label="Download progress" value="500" max="1000"/);

    // Reranker: the custom remote endpoint is admin only (7.25.4), so the HTTP page lists it with a hint and no form or URL field
    assert.match(html, /Custom Remote HTTP/);
    assert.doesNotMatch(html, /name="choice" value="remote"/);
    assert.doesNotMatch(html, /name="baseUrl"/);
    assert.match(html, /name="choice" value="voyage"/);
    assert.doesNotMatch(html, /name="choice" value="jina"/, "jina key is false so switch button is withheld");
  });

  it("offers no re-embedding step on the HTTP page (it has no operator.admin scope) and says where to run them", async () => {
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

    for (const [state, confirmed] of [["planned", false], ["planned", true], ["running", false], ["validating", true], ["ready_to_switch", true], ["completed", false], ["failed", false]]) {
      const html = await renderMigration(state, confirmed);
      assert.doesNotMatch(html, /value="reembedding\./, `${state}/${confirmed} must not render a re-embedding form`);
      assert.match(html, /Needs operator\.admin[^<]*Braucht operator\.admin/, `${state}/${confirmed} names the admin requirement in both languages`);
      assert.match(html, /mig-99/, `${state}/${confirmed} still shows the migration status`);
    }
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

  it("Phase 3: renders all 5 pure inline SVG charts and ? help popovers in both writable and zero-JS read-only modes without title attributes", async () => {
    const projection = buildControlPlaneProjection({
      config: resolveEffectiveConfig({ gc: { maxMemoryCount: 40000, maxDbSizeMb: 2048 } }),
      capabilities: { reranker: true },
      providers: {
        embedding: { provider: "local-transformers", model: "jinaai/jina-embeddings-v5-text-nano-retrieval", dimensions: 768 },
        reranker: { provider: "local-transformers", model: "jinaai/jina-reranker-v2-base-multilingual" },
      },
      health: {
        status: "ready",
        observedAt: 10_000,
        namespaces: [],
        cards: {
          byAgent: [{ id: "main", cards: 32000 }, { id: "bernhardine", cards: 8500 }],
          byWorkspace: [],
          byUser: [],
          byPrimaryAgent: [{ id: "main", cards: 32000 }],
        },
        storage: { bytes: 512, complete: true },
        lastError: null,
      },
      gcReport: {
        runs: 2,
        lastRun: {
          at: 9_000,
          totalArchived: 4,
          totalSkipped: 0,
          agents: [
            { agentId: "main", memoryCount: 32000, dbSizeMb: 610.5, archived: 4, ok: true },
            { agentId: "bernhardine", memoryCount: 8500, dbSizeMb: 180.2, archived: 0, ok: true },
          ],
        },
      },
    });
    projection.supersessionRecall = {
      total: { recalls: 20, avgMs: 42.5, maxMs: 90, timeouts: 1, timeoutRate: 0.05, marked: 3, plannedMarked: 4, inserted: 1, plannedInserted: 2 },
      byAgent: [{
        agentId: "main",
        recalls: 20,
        avgMs: 42.5,
        maxMs: 90,
        timeouts: 1,
        timeoutRate: 0.05,
        marked: 3,
        plannedMarked: 4,
        inserted: 1,
        plannedInserted: 2,
        backfill: { checkedRows: 50, eligibleRows: 100, enabled: true, callsToday: 12, cursorAt: 10_000, done: false, openFailures: 0, finalFailures: 0 },
      }],
    };

    // 1. Read-only mode: all 5 inline SVGs + ? help popovers render cleanly with ZERO script, ZERO form, ZERO live refresh bar, ZERO title=
    const roHandler = createControlUiHttpHandler({ getProjection: async () => projection, now: () => 12_000 });
    const roRes = collectingResponse();
    await roHandler({ method: "GET", url: CONTROL_UI_PATH, headers: { host: "127.0.0.1:18789" } }, roRes);
    const roHtml = roRes.body;
    assert.match(roRes.getHeader("content-security-policy"), /default-src 'none'/);
    assert.doesNotMatch(roHtml, /<script|<form|fetch\s*\(/i);
    assert.doesNotMatch(roHtml, /plur1bus-refresh-select/);
    assert.doesNotMatch(roHtml, /title="/, "no SVG chart or ? help tip may emit a title attribute");
    assert.match(roHtml, /class="viz-svg viz-pipeline"/);
    assert.match(roHtml, /class="viz-svg viz-donut"/);
    assert.match(roHtml, /id="viz-partitions-title"/);
    assert.match(roHtml, /class="viz-svg viz-gauge"/);
    assert.match(roHtml, /class="viz-sup-wrap"/);
    assert.match(roHtml, /class="help-tip" tabindex="0" role="note"/);
    assert.match(roHtml, /class="help-popover"/);
    assert.match(roHtml, /class="help-effect"/);
    assert.match(roHtml, /data-jump-card="capture"/);
    assert.match(roHtml, /data-jump-card="emotion-t3"/);
    assert.match(roHtml, /id="feature-card-emotion-t3"/);
    assert.doesNotMatch(roHtml, /Emotion unknown/);
    assert.doesNotMatch(roHtml, /Recall &amp; Lexic…/);
    assert.match(roHtml, /Recall \+ FTS/);
    assert.match(roHtml, /data-jump-feature-state="enabled"/);
    assert.match(roHtml, /data-filter-partition="main"/);

    // 2. Writable mode: emits live auto-refresh selector, partition sort button, clickable chart attributes, and ? help popovers
    const rwHandler = createControlUiHttpHandler({
      getProjection: async () => projection,
      now: () => 12_000,
      write: { mode: "all", tokens: createFormTokenStore(), applyAction: async () => ({ ok: true, code: "setting_saved" }) },
    });
    const rwRes = collectingResponse();
    await rwHandler({ method: "GET", url: CONTROL_UI_PATH, headers: { host: "127.0.0.1:18789" } }, rwRes);
    const rwHtml = rwRes.body;
    assert.match(rwHtml, /id="plur1bus-refresh-select"/);
    assert.match(rwHtml, /<option value="5">5s<\/option><option value="15">15s<\/option><option value="30">30s<\/option><option value="off">Off<\/option>/);
    assert.match(rwHtml, /data-partition-sort="cards-desc"/);
    assert.match(rwHtml, /id="feature-card-capture"/);

    // 3. Minimal credentials-only render STILL has zero title= attributes despite KPI/charts/help tips
    const credHandler = createControlUiHttpHandler({
      getProjection: async () => ({ schemaVersion: 2, credentials: { embedding: { status: "configured", source: "store" } } }),
    });
    const credRes = collectingResponse();
    await credHandler({ method: "GET", url: CONTROL_UI_PATH }, credRes);
    assert.doesNotMatch(credRes.body, /title="/, "credentials-only render stays 100% free of title attributes");
  });

  it("Phase 3: client script supports selectable live auto-refresh with sessionStorage persistence, dirty guard, and ? popover tap/Escape toggle", async () => {
    const handler = createControlUiHttpHandler({
      getProjection: async () => buildControlPlaneProjection({ config: resolveEffectiveConfig({}) }),
      write: { mode: "all", tokens: createFormTokenStore(), applyAction: async () => ({ ok: true, code: "setting_saved" }) },
    });
    const res = collectingResponse();
    await handler({ method: "GET", url: CONTROL_UI_PATH, headers: { host: "127.0.0.1:18789" } }, res);
    const scriptSrc = res.body.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
    assert.ok(scriptSrc);

    const store = new Map();
    const docListeners = {};
    const intervals = [];
    const cleared = [];
    const navigation = [];
    const refreshListeners = {};
    const dotClasses = new Set(["is-paused"]);
    const refreshSelect = {
      id: "plur1bus-refresh-select",
      value: "auto",
      addEventListener: (ev, fn) => { refreshListeners[ev] = fn; },
    };
    const liveDot = {
      classList: { toggle: (cls, force) => { if (force) dotClasses.add(cls); else dotClasses.delete(cls); } },
    };
    const liveElapsed = { textContent: "Updated just now" };
    const tipClasses = new Set();
    const tipListeners = {};
    const helpTip = {
      classList: {
        contains: (c) => tipClasses.has(c),
        add: (c) => tipClasses.add(c),
        remove: (c) => tipClasses.delete(c),
        toggle: (c, f) => { if (f) tipClasses.add(c); else tipClasses.delete(c); },
      },
      querySelector: () => null,
      addEventListener: (ev, fn) => { tipListeners[ev] = fn; },
    };

    const doc = {
      hidden: false,
      activeElement: refreshSelect,
      documentElement: { setAttribute() {}, style: { setProperty() {} } },
      addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
      getElementById: (id) => (
        id === "plur1bus-refresh-select" ? refreshSelect
          : id === "plur1bus-live-dot" ? liveDot
            : id === "plur1bus-live-elapsed" ? liveElapsed
              : null
      ),
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === ".help-tip" ? [helpTip] : []),
    };

    runInNewContext(scriptSrc, {
      document: doc,
      window: {
        innerWidth: 1440,
        parent: null,
        location: { origin: "http://127.0.0.1:18789", search: "?tab=overview", hash: "", replace: (url) => navigation.push(url) },
        addEventListener() {},
      },
      sessionStorage: {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
      },
      URLSearchParams,
      FormData: class { *[Symbol.iterator]() {} },
      fetch: async () => {},
      console,
      Date,
      setTimeout: () => 1,
      clearTimeout() {},
      setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
      clearInterval: (id) => { cleared.push(id); },
    });

    // Switch live refresh from auto -> 5s
    refreshSelect.value = "5";
    refreshListeners.change();
    assert.equal(store.get("plur1bus:refreshMode"), "5");
    assert.equal(dotClasses.has("is-paused"), false);
    const fiveSec = intervals.find((entry) => entry.ms === 5000);
    assert.ok(fiveSec, "must schedule a 5000ms interval");

    // Firing while focused on #plur1bus-refresh-select still refreshes cleanly
    fiveSec.fn();
    assert.deepEqual(navigation, [`${CONTROL_UI_PATH}?tab=overview`]);

    // Changing refresh select must NOT mark form dirty, whereas editing another input MUST pause refresh
    docListeners.input.forEach((fn) => fn({ target: { tagName: "SELECT", id: "plur1bus-refresh-select" } }));
    fiveSec.fn();
    assert.equal(navigation.length, 2);
    docListeners.input.forEach((fn) => fn({ target: { tagName: "INPUT", type: "number", id: "setting-x" } }));
    fiveSec.fn();
    assert.equal(navigation.length, 2, "dirty form pauses auto-refresh");

    // Switching to Off clears timer and pauses indicator
    refreshSelect.value = "off";
    refreshListeners.change();
    assert.equal(store.get("plur1bus:refreshMode"), "off");
    assert.equal(dotClasses.has("is-paused"), true);
    assert.ok(cleared.length >= 1);

    // ? help popover opens on click and closes on Escape
    tipListeners.click({ preventDefault() {}, stopPropagation() {} });
    assert.equal(tipClasses.has("is-open"), true);
    docListeners.keydown.forEach((fn) => fn({ key: "Escape" }));
    assert.equal(tipClasses.has("is-open"), false);
  });
});
