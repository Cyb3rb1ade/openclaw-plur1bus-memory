// Dashboard findings N57-H-7 to H-16: switches that break or move the store, shown values, dead switches and model choices.
import assert from "node:assert/strict";
import test from "node:test";

import { createReminderDecisionController } from "../adapter/openclaw/register-local-decision.js";
import { mountPlur1busApp } from "../dist/control-ui/jev-key/app.js";
import { SETTINGS_DE } from "../dist/control-ui/jev-key/catalog-de.js";
import { createSettingMutator, dashboardSetting, projectDashboardSettings, settingValue } from "../lib/dashboard-settings.js";
import { resolveNamespaceLayout } from "../lib/namespace-config.js";
import { EMBEDDINGGEMMA2_EMBEDDING_PROFILE, JINA_V5_NANO_EMBEDDING_PROFILE as JINA } from "../lib/providers/local-model-artifacts.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { RERANK_PRESETS } from "../lib/providers/reranker-remote.js";
import { LEXICAL_ARM_DEFAULTS } from "../lib/recall-lexical-arm.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { applyControlUiWriteAction, writeResultText } from "../lib/setup/control-ui-write.js";
import { renderProjection } from "../lib/setup/control-ui/views.js";
import { resolveSupersessionConfig } from "../lib/supersession-recall.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

const PLUGIN = "memory-lancedb-namespaced";
const GEMMA = EMBEDDINGGEMMA2_EMBEDDING_PROFILE.model;

/** Send one setting through the action the pages use; returns the answer and the config afterwards. */
async function setSetting(config, setting, value) {
  const draft = { plugins: { entries: { [PLUGIN]: { config } } } };
  const mutate = createSettingMutator({ api: { runtime: { config: { mutateConfigFile: async ({ mutate: run }) => run(draft) } } }, validate: resolveEffectiveConfig });
  const answer = await applyControlUiWriteAction({ action: "setting.set", form: new URLSearchParams({ setting, value }), mode: "all", access: "admin", deps: { setSetting: mutate } });
  return { answer, config: draft.plugins.entries[PLUGIN].config };
}

async function mount({ tab, language = "en", change = () => {} }) {
  const payload = buildRichMockPayload({ writeMode: "all", language });
  change(payload);
  const mock = createMockHost({ canWrite: true, canAdmin: true, statusPayload: payload, locale: language, onAction: async () => ({ ok: true, code: "setting_saved", message: "ok" }) });
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab } });
  await flushMicrotasks();
  return {
    container, handle,
    sent: (action) => mock.rpcCalls.filter((entry) => entry.params?.action === action).map((entry) => entry.params.payload),
    buttons: (text) => container.querySelectorAll("button").filter((entry) => entry.textContent.trim() === text),
    dialog: () => container.querySelector('[role="dialog"]'),
  };
}

test("N57-H-7: the batch size is saved only for the local model that knows it", async () => {
  const id = "embedding.local.maxBatchSize";
  const local = (model) => ({ embedding: { provider: "local-transformers", local: { model } } });
  for (const config of [local(JINA.model), { embedding: { provider: "local-transformers" } }, { embedding: { provider: "openai", model: "text-embedding-3-large" } }, {}]) {
    const result = await setSetting(config, id, "8");
    assert.deepEqual(result.answer, { ok: false, code: "denied_batch_model" });
    assert.equal(result.config, config, "nothing is written");
  }
  assert.equal(new LocalTransformersEmbeddingProvider({ model: JINA.model, dimensions: JINA.dimensions, maxBatchSize: 8 }).maxBatchSize, undefined,
    "another local model starts and ignores a value left from before");
  const allowed = await setSetting(local(GEMMA), id, "8");
  assert.equal(allowed.answer.code, "setting_saved");
  assert.equal(allowed.config.embedding.local.maxBatchSize, 8);
  // The precision is part of the vector space; it changes only by a migration.
  assert.equal(dashboardSetting("embedding.local.dtype"), null);
  assert.equal((await setSetting(local(GEMMA), "embedding.local.dtype", "q4")).answer.ok, false);
});

test("N57-H-8: the cross-namespace switch never moves a store without namespaces", async () => {
  const id = "namespaces.crossNamespaceRecall";
  const layout = (config) => resolveNamespaceLayout("/data/cards", resolveEffectiveConfig(config).namespaces || {}, { explicit: Object.hasOwn(config, "namespaces") });
  for (const value of ["true", "false"]) {
    const plain = { language: "de" };
    const result = await setSetting(plain, id, value);
    assert.deepEqual(result.answer, { ok: false, code: "denied_no_namespaces" });
    assert.equal(layout(result.config).mode, layout(plain).mode);
  }
  const named = await setSetting({ namespaces: { activeWriteNamespace: "cards", legacyReadOnlyNamespaces: ["old"] } }, id, "true");
  assert.equal(named.answer.code, "setting_saved");
  assert.equal(named.config.namespaces.crossNamespaceRecall, true);
  for (const code of ["denied_no_namespaces", "denied_batch_model"]) assert.ok(writeResultText(code));
});

test("N57-H-9: without a choice the pages show the value that runs", () => {
  const shown = (id, config = {}) => settingValue(config, dashboardSetting(id));
  assert.equal(shown("recall.lexicalArm.topK"), LEXICAL_ARM_DEFAULTS.topK);
  assert.equal(shown("recall.supersession.backfill.maxCallsPerDay"), resolveSupersessionConfig({}).backfill.maxCallsPerDay);
  for (const [provider, preset] of Object.entries(RERANK_PRESETS)) {
    assert.equal(shown("reranker.protocol", { reranker: { provider } }), preset.protocol, provider);
    assert.equal(shown("reranker.protocol", { reranker: { provider, protocol: "tei" } }), "tei");
  }
  assert.equal(shown("reranker.protocol"), "cohere");
});

test("N57-H-10: switches no code reads are not offered", () => {
  for (const id of ["neo.mode", "metaCognition.fallbackOnError", "emotion.t3.fallbackOnError", "obsidianBridge.writeManagedBlocks", "obsidianBridge.semanticGraph.proposalOnly"]) {
    assert.equal(dashboardSetting(id), null, id);
    assert.equal(Object.hasOwn(SETTINGS_DE, id), false, id);
  }
  assert.deepEqual(Object.keys(SETTINGS_DE).filter((id) => !dashboardSetting(id)), []);
});

test("N57-H-11: the drain class is named as the exact class it is, and the help names what a switch does", () => {
  assert.deepEqual({ ...dashboardSetting("neo.embeddingDrain.impact").valueLabels }, { low: "Low", medium: "Medium", high: "High", critical: "Critical", all: "All" });
  const says = [
    ["recall.contextWeighting.groupSafety", /quotations/, /Zitat/],
    ["recall.contextWeighting.groupSafetyStrict", /read like instructions/, /Anweisung/],
    ["groupReasoningFilter.enabled", /another bot/, /anderen Bots/],
    ["recall.keywordFallback.enabled", /embedding of the query/, /Embedding der Anfrage/],
    ["reminders.ask.ownPlans", /the user/, /der Nutzer/],
    ["neo.embeddingDrain.impact", /exactly/, /genau/],
    ["recall.supersession.predecessorMode", /changes or history/, /Änderungen oder Verlauf/],
    ["recall.adaptiveBudget.enabled", /length of the question/, /Länge der Anfrage/],
    ["obsidianBridge.auditLog", /not logged/, /nicht protokolliert/],
    ["gc.maxDbSizeMb", /weakest/, /schwächsten/],
  ];
  for (const [id, en, de] of says) {
    assert.match(dashboardSetting(id).hint, en, id);
    assert.match(SETTINGS_DE[id].help, de, id);
  }
});

function controllerFor(reminders, decisionModel) {
  const gone = [];
  const patches = [];
  const controller = createReminderDecisionController({
    cfg: { reminders, decisionModel }, runtime: {},
    preparation: {
      status: (id) => ({ state: gone.includes(id) ? "missing" : "ready", bytesTotal: 7 }),
      download: async () => {}, prepare: async () => ({}), remove: async (id) => { gone.push(id); }, stop: async () => {},
    },
    supervisor: { select() {}, restart: () => false, snapshot: () => ({ state: "idle" }), endpoint: async () => null, async stop() {} },
  });
  const send = (action, form) => applyControlUiWriteAction({
    action, form: new URLSearchParams(form), mode: "all",
    deps: { reminderDecisionAction: (request) => controller.apply(request, async (patch) => { patches.push(patch); }) },
  });
  return { controller, gone, patches, send };
}

test("N57-H-12: removing a model resets the detection only when it was the chosen one", async () => {
  const local = { model: "d1-2b" };
  for (const [reminders, decisionModel, mode] of [
    [{ decider: "parser", local }, undefined, "parser"],
    [{ decider: "jev", local }, undefined, "jev"],
    [{ local }, { provider: "off" }, "parser"],
    [{ decider: "local", local: { model: "kev-4b" } }, undefined, "local"],
  ]) {
    const state = controllerFor(reminders, decisionModel);
    assert.deepEqual(await state.send("reminderDecision.remove", { model: "d1-2b" }), { ok: true, code: "reminder_removed_unused" });
    assert.deepEqual(state.gone, ["d1-2b"]);
    assert.deepEqual(state.patches, []);
    assert.equal(state.controller.snapshot().mode, mode);
  }
  const chosen = controllerFor({ decider: "local", local });
  assert.deepEqual(await chosen.send("reminderDecision.remove", { model: "d1-2b" }), { ok: true, code: "reminder_removed" });
  assert.equal(chosen.controller.snapshot().mode, "auto");
  // A gateway that cannot write its config still refuses before anything is deleted.
  const readOnly = controllerFor({ decider: "parser", local });
  assert.equal((await readOnly.controller.apply({ operation: "remove", model: "d1-2b" })).code, "config_write_unavailable");
  assert.deepEqual(readOnly.gone, []);
});

test("N57-H-12: both pages say what removing a model does to the detection", async () => {
  const change = (mode) => (payload) => {
    Object.assign(payload.status.reminderDecision, { mode, selectedModel: "d1-2b" });
    for (const model of payload.status.reminderDecision.models) model.state = "ready";
  };
  for (const [mode, text] of [["local", /resets detection to Automatic/], ["parser", /choice stays as it is/]]) {
    const page = await mount({ tab: "reminders", change: change(mode) });
    try {
      page.buttons("Remove")[0].click();
      await flushMicrotasks();
      assert.match(page.dialog().textContent, text);
    } finally { page.handle.dispose(); }
    const payload = buildRichMockPayload({ writeMode: "all" });
    change(mode)(payload);
    const html = renderProjection({ schemaVersion: 2, reminderDecision: payload.status.reminderDecision }, 0, { mode: "all", token: "t" });
    assert.equal(html.includes("Die Erkennung steht danach auf Automatisch"), mode === "local");
  }
});

test("N57-H-13: the model chosen with Automatic is saved, and other choices still leave it alone", async () => {
  const state = controllerFor({ decider: "auto", local: { model: "d1-2b" } });
  assert.equal((await state.send("reminderDecision.switch", { choice: "auto", model: "kev-4b" })).ok, true);
  assert.equal(state.patches.at(-1).model, "kev-4b");
  assert.equal(state.controller.snapshot().selectedModel, "kev-4b");
  await state.send("reminderDecision.switch", { choice: "typesafe", model: "d1-2b" });
  assert.equal(state.patches.at(-1).model, undefined);
  assert.equal(state.controller.snapshot().selectedModel, "kev-4b");
});

const settingRow = (page, id) => page.container.querySelectorAll("div").find((node) => node.getAttribute("data-setting-id") === id);

test("N57-H-14: a chosen model the host no longer lists is not called unset", async () => {
  for (const [language, text] of [["en", "gone/model (no longer configured)"], ["de", "gone/model (nicht mehr konfiguriert)"]]) {
    const page = await mount({ tab: "models", language, change: (payload) => {
      payload.status.settings = projectDashboardSettings({ llmRouter: { defaultModel: "gone/model" } });
    } });
    try {
      assert.ok(page.container.textContent.includes(text), language);
    } finally { page.handle.dispose(); }
  }
});

test("N57-H-15: a running value below the slider's range is shown as it is until the slider moves", async () => {
  const id = "recall.supersession.timeoutMs";
  const page = await mount({ tab: "features", change: (payload) => {
    payload.status.settings = projectDashboardSettings({ recall: { supersession: { timeoutMs: 5 } } });
  } });
  try {
    const row = settingRow(page, id);
    const output = row.querySelectorAll("output")[0];
    assert.equal(output.textContent, "5 ms");
    const range = row.querySelectorAll("input")[0];
    range.value = "200";
    range.dispatchEvent({ type: "input", target: range });
    assert.equal(output.textContent, "200 ms");
  } finally { page.handle.dispose(); }
});

test("N57-H-16: the native page asks before it deletes the stored Jev key", async () => {
  const page = await mount({ tab: "features" });
  try {
    page.buttons("Remove stored key")[0].click();
    await flushMicrotasks();
    assert.match(page.dialog().textContent, /cannot be shown or restored/);
    assert.deepEqual(page.sent("capture.jevKey.remove"), []);
    page.dialog().querySelectorAll("button").find((node) => node.textContent === "Confirm").click();
    await flushMicrotasks();
    assert.equal(page.sent("capture.jevKey.remove").length, 1);
  } finally { page.handle.dispose(); }
});
