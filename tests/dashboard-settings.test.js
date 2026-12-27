import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

import {
  DASHBOARD_SETTINGS,
  createSettingMutator,
  dashboardSetting,
  parseSettingValue,
  projectDashboardSettings,
  settingValue,
} from "../lib/dashboard-settings.js";
import { FEATURE_DEFINITIONS } from "../lib/feature-definitions.js";
import { buildControlPlaneProjection, FEATURE_CARD_DEFINITIONS } from "../lib/control-plane-projection.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { applyControlUiWriteAction, createFormTokenStore } from "../lib/setup/control-ui-write.js";
import { createControlUiHttpHandler } from "../lib/setup/control-ui-plugin-runtime.js";
import { catalogModelIds, grantModelPermission } from "../lib/featureModels.js";

const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));

function schemaNode(path) {
  let node = { properties: manifest.configSchema.properties };
  for (const key of path) {
    node = node?.properties?.[key];
    if (!node) return null;
  }
  return node;
}
function postForm(form, host = "127.0.0.1:18789") {
  const body = new URLSearchParams(form).toString();
  return {
    method: "POST",
    url: "/plugins/memory-lancedb-namespaced/control",
    headers: { host, "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
  };
}


test("jede Einstellung zeigt auf einen Schema-Schluessel mit passendem Typ und liegt auf einer echten Karte", () => {
  const cards = new Set([...FEATURE_CARD_DEFINITIONS.map((card) => card.id), "llm-tasks"]);
  const ids = new Set();
  for (const setting of DASHBOARD_SETTINGS) {
    assert.ok(!ids.has(setting.id), `doppelte Kennung ${setting.id}`);
    ids.add(setting.id);
    assert.ok(cards.has(setting.card), `${setting.id}: Karte ${setting.card} gibt es nicht`);
    const node = schemaNode(setting.path);
    assert.ok(node, `${setting.id}: ${setting.path.join(".")} steht nicht im Schema`);
    const types = [].concat(node.type ?? []);
    if (setting.type === "boolean") assert.ok(types.includes("boolean"), `${setting.id} ist im Schema kein boolean`);
    if (setting.type === "number") {
      assert.ok(types.includes("number") || types.includes("integer"), `${setting.id} ist im Schema keine Zahl`);
      if (node.minimum !== undefined) assert.ok(setting.min >= node.minimum, `${setting.id}: min unter dem Schema-Minimum`);
    }
    if (setting.type === "enum" && Array.isArray(node.enum)) {
      for (const value of setting.values) assert.ok(node.enum.includes(value), `${setting.id}: ${value} nicht im Schema-Enum`);
    }
  }
});

test("Schalter kommen aus den Feature-Definitionen, ohne den Sidecar-Schalter", () => {
  const toggles = DASHBOARD_SETTINGS.filter((setting) => setting.id.startsWith("feature."));
  assert.equal(toggles.some((setting) => setting.id === "feature.dreamingSidecarCompat"), false);
  assert.equal(toggles.some((setting) => setting.id === "feature.autoCapture"), true);
  assert.equal(toggles.length, FEATURE_DEFINITIONS.length - 1, "alle ausser dem Sidecar-Schalter");
  assert.deepEqual([...dashboardSetting("feature.decisionTrace").path], ["recall", "decisionTrace", "enabled"]);
  assert.equal(dashboardSetting("feature.decisionTrace").defaultValue, true);
  assert.deepEqual([...dashboardSetting("feature.semanticCompression").path], ["recall", "semanticCompression", "enabled"]);
  assert.equal(dashboardSetting("feature.semanticCompression").defaultValue, true);
  const nudge = dashboardSetting("feature.reactionNudge");
  assert.equal(nudge.type, "enum");
  assert.deepEqual([...nudge.values], ["auto", true, false]);
  assert.equal(nudge.defaultValue, "auto");
  assert.equal(dashboardSetting("security.allowedUserIds"), null, "nie aus dem Web schreibbar");
  assert.equal(dashboardSetting("controlUi.writeActions"), null);
  assert.equal(dashboardSetting("__proto__"), null);
});

test("liest den laufenden Wert so, wie ihn der Laufzeitpfad auslegt", () => {
  const toggle = dashboardSetting("feature.autoRecall");
  assert.equal(settingValue({}, toggle), true, "fehlend heisst an");
  assert.equal(settingValue({ autoRecall: false }, toggle), false);
  const merging = dashboardSetting("feature.merging");
  assert.equal(settingValue({ merging: { enabled: false } }, merging), false);
  assert.equal(settingValue({ merging: { threshold: 0.5 } }, merging), true);
  assert.equal(settingValue({ reactionNudge: { enabled: false } }, dashboardSetting("feature.reactionNudge")), false);
  assert.equal(settingValue({}, dashboardSetting("feature.reactionNudge")), "auto");
  assert.equal(settingValue({}, dashboardSetting("feature.conversationReactivationRecall")), true, "v7.25.1 standardmaessig an");
  assert.equal(settingValue({ conversationReactivationRecall: { enabled: false } }, dashboardSetting("feature.conversationReactivationRecall")), false);
  assert.equal(settingValue({ gc: { maxMemoryCount: 150000 } }, dashboardSetting("gc.maxMemoryCount")), 150000);
  assert.equal(settingValue({}, dashboardSetting("gc.maxMemoryCount")), null, "kein Wert, keine erfundene Vorgabe");
  assert.equal(settingValue({ llmRouter: { defaultModel: "anthropic/x" } }, dashboardSetting("llmRouter.defaultModel")), "anthropic/x");
});

test("nimmt nur Werte aus der geschlossenen Menge und innerhalb der Grenzen", () => {
  const bool = dashboardSetting("merging.autoApply");
  assert.deepEqual(parseSettingValue(bool, "true"), { ok: true, value: true });
  assert.deepEqual(parseSettingValue(bool, "false"), { ok: true, value: false });
  assert.equal(parseSettingValue(bool, "yes").ok, false);
  assert.equal(parseSettingValue(bool, "").ok, false);
  const mode = dashboardSetting("skillMiner.autoApply");
  assert.deepEqual(parseSettingValue(mode, " on "), { ok: true, value: "on" });
  assert.equal(parseSettingValue(mode, "always").ok, false);
  const cap = dashboardSetting("gc.maxMemoryCount");
  assert.deepEqual(parseSettingValue(cap, "150000"), { ok: true, value: 150000 });
  assert.equal(parseSettingValue(cap, "0").ok, false, "unter dem Minimum");
  assert.equal(parseSettingValue(cap, "1.5").ok, false, "keine Bruchzahl");
  assert.equal(parseSettingValue(cap, "1e5").ok, false);
  assert.equal(parseSettingValue(cap, "99999999999").ok, false, "ueber dem Maximum");
  const promotions = dashboardSetting("schicht15.maxPromotionsPerRun");
  assert.deepEqual(parseSettingValue(promotions, "0"), { ok: true, value: 0 }, "0 heisst unbegrenzt und ist erlaubt");
  const model = dashboardSetting("llmRouter.defaultModel");
  assert.deepEqual(parseSettingValue(model, ""), { ok: true, value: "" }, "leer entfernt den Standard");
  assert.equal(parseSettingValue(model, "../x").ok, false);
  assert.equal(parseSettingValue(null, "true").ok, false);
});

function host(config = {}) {
  return {
    agents: { defaults: { model: { primary: "openai/base" }, models: { "openai/base": {}, "anthropic/haiku": { alias: "fast" } } }, entries: { main: { heartbeat: {} } } },
    plugins: { entries: { "memory-lancedb-namespaced": { llm: { allowModelOverride: true, allowedModels: ["openai/base"] }, config } } },
  };
}

function mutatorFor(draft, extra = {}) {
  return createSettingMutator({
    api: { runtime: { config: { async mutateConfigFile(request) { return request.mutate(draft); } } } },
    validate: resolveEffectiveConfig,
    modelCatalog: catalogModelIds,
    grantModel: grantModelPermission,
    ...extra,
  });
}

test("der Mutator schreibt genau einen Pfad, laesst den Rest stehen und prueft das Ergebnis gegen das Schema", async () => {
  const draft = host({ merging: { threshold: 0.7, apiKey: "SECRET" }, autoRecall: true });
  const mutate = mutatorFor(draft);
  const config = () => draft.plugins.entries["memory-lancedb-namespaced"].config;
  assert.deepEqual(await mutate({ id: "feature.merging", value: "false" }), { id: "feature.merging", value: false });
  assert.equal(config().merging.enabled, false);
  assert.equal(config().merging.threshold, 0.7, "Nachbarschluessel bleiben");
  assert.equal(config().merging.apiKey, "SECRET");
  assert.equal(config().autoRecall, true);
  await mutate({ id: "feature.autoRecall", value: "false" });
  assert.equal(config().autoRecall, false);
  await mutate({ id: "continuityEngine.doctor.enabled", value: "true" });
  assert.equal(config().continuityEngine.doctor.enabled, true, "tiefe Pfade werden angelegt");
  await mutate({ id: "feature.reactionNudge", value: "auto" });
  assert.equal(config().reactionNudge.enabled, "auto");
  assert.doesNotThrow(() => resolveEffectiveConfig(config()));
  await assert.rejects(() => mutate({ id: "gc.maxMemoryCount", value: "abc" }), /Invalid setting/);
  await assert.rejects(() => mutate({ id: "nonsense.key", value: "1" }), /Invalid setting/);
});

test("die GC-Obergrenze faellt nie unter den groessten laufenden Bestand", async () => {
  const draft = host({ gc: { maxMemoryCount: 150000 } });
  const config = () => draft.plugins.entries["memory-lancedb-namespaced"].config;
  const mutate = mutatorFor(draft, { maxAgentCards: async () => 32066 });
  await assert.rejects(() => mutate({ id: "gc.maxMemoryCount", value: "30000" }), (error) => error.code === "denied_value");
  assert.equal(config().gc.maxMemoryCount, 150000, "nichts geschrieben");
  await mutate({ id: "gc.maxMemoryCount", value: "40000" });
  assert.equal(config().gc.maxMemoryCount, 40000);
  // Ohne Zaehler ist der Schutz nicht pruefbar: keine potenziell destruktive
  // Aenderung — und ein eigener Code, damit die Oberflaeche den echten Grund
  // nennt statt "ausserhalb des erlaubten Bereichs".
  await assert.rejects(() => mutatorFor(draft, { maxAgentCards: async () => null })({ id: "gc.maxMemoryCount", value: "5" }),
    (error) => error.code === "denied_unknown_count");
  assert.equal(config().gc.maxMemoryCount, 40000);
});

test("das Standardmodell wird gegen den Katalog geprueft und gibt genau dieses Modell frei", async () => {
  const draft = host({});
  const entry = () => draft.plugins.entries["memory-lancedb-namespaced"];
  const mutate = mutatorFor(draft);
  await assert.rejects(() => mutate({ id: "llmRouter.defaultModel", value: "unknown/model" }), /no longer configured/);
  await mutate({ id: "llmRouter.defaultModel", value: "anthropic/haiku" });
  assert.equal(entry().config.llmRouter.defaultModel, "anthropic/haiku");
  assert.deepEqual(entry().llm.allowedModels, ["openai/base", "anthropic/haiku"], "Freigabe wie bei einer Aufgabenwahl");
  await mutate({ id: "llmRouter.defaultModel", value: "" });
  assert.equal(entry().config.llmRouter.defaultModel, undefined, "leer entfernt den Schluessel statt eines leeren Strings");
  assert.deepEqual(entry().llm.allowedModels, ["openai/base", "anthropic/haiku"], "Zuruecksetzen entzieht nichts");
  assert.doesNotThrow(() => resolveEffectiveConfig(entry().config));
});

test("ohne Validator oder Konfigurationsschreiber gibt es keinen Mutator", () => {
  assert.throws(() => createSettingMutator({ api: {}, validate: resolveEffectiveConfig }), /mutateConfigFile/);
  assert.throws(() => createSettingMutator({ api: { runtime: { config: { mutateConfigFile() {} } } } }), /validator/);
});

test("die Schreibaktion verlangt den vollen Schreibmodus und reicht nur geprueft weiter", async () => {
  const calls = [];
  const deps = { setSetting: async (request) => { calls.push(request); } };
  const form = new URLSearchParams({ setting: "feature.merging", value: "false" });
  assert.deepEqual(await applyControlUiWriteAction({ action: "setting.set", form, mode: "off", deps }), { ok: false, code: "denied_mode" });
  assert.deepEqual(await applyControlUiWriteAction({ action: "setting.set", form, mode: "reranker", deps }), { ok: false, code: "denied_mode" });
  assert.deepEqual(
    await applyControlUiWriteAction({ action: "setting.set", form: new URLSearchParams({ setting: "feature.merging", value: "maybe" }), mode: "all", deps }),
    { ok: false, code: "denied_value" },
  );
  assert.deepEqual(
    await applyControlUiWriteAction({ action: "setting.set", form: new URLSearchParams({ setting: "security.allowedUserIds", value: "1" }), mode: "all", deps }),
    { ok: false, code: "denied_value" },
  );
  assert.deepEqual(await applyControlUiWriteAction({ action: "setting.set", form, mode: "all", deps: {} }), { ok: false, code: "denied_action" });
  assert.deepEqual(await applyControlUiWriteAction({ action: "setting.set", form, mode: "all", deps }), { ok: true, code: "setting_saved" });
  assert.deepEqual(calls, [{ id: "feature.merging", value: "false" }]);
  const refused = { setSetting: async () => { const error = new Error("refused"); error.code = "denied_value"; throw error; } };
  assert.deepEqual(await applyControlUiWriteAction({ action: "setting.set", form, mode: "all", deps: refused }), { ok: false, code: "denied_value" });
});

test("die Projektion liefert je Karte die Zeilen mit Wert, nie die ganze Konfiguration", () => {
  const projection = buildControlPlaneProjection({ config: resolveEffectiveConfig({ merging: { enabled: false, apiKey: "SECRET" }, gc: { maxMemoryCount: 150000 } }) });
  const merging = projection.settings.byCard.merging.find((row) => row.id === "feature.merging");
  assert.equal(merging.value, false);
  assert.equal(projection.settings.byCard.gc.find((row) => row.id === "gc.maxMemoryCount").value, 150000);
  assert.doesNotMatch(JSON.stringify(projection.settings), /SECRET/);
  for (const card of ["reactivation", "reaction-nudge", "morning-review", "evening-review", "style-directive"]) {
    assert.ok(projection.featureCards.some((entry) => entry.id === card), `Karte ${card}`);
  }
  assert.equal(projection.featureCards.find((entry) => entry.id === "style-directive").effective, true, "eine Karte ohne Schalter ist an");
  assert.equal(projection.settings.byCard["style-directive"].length, 3);
});

async function render(config, writable) {
  const projection = buildControlPlaneProjection({ config: resolveEffectiveConfig(config), hostConfig: host(config) });
  const handler = createControlUiHttpHandler({
    getProjection: async () => projection,
    write: writable ? { mode: "all", tokens: createFormTokenStore(), applyAction: async () => ({ ok: true, code: "setting_saved" }) } : null,
  });
  const response = { statusCode: 0, setHeader() {}, end(body) { this.body = body; } };
  await handler({ method: "GET", url: "/plugins/memory-lancedb-namespaced/control", headers: { host: "localhost" } }, response);
  assert.equal(response.statusCode, 200);
  return response.body;
}

test("die Karten zeigen ihre Einstellungen; ohne Schreibrecht ohne Formular", async () => {
  const html = await render({ merging: { enabled: false }, gc: { maxMemoryCount: 150000 } }, true);
  assert.match(html, /name="setting" value="feature\.merging"/);
  assert.match(html, /<option value="false" selected>Off<\/option>/);
  assert.match(html, /name="setting" value="gc\.maxMemoryCount"[\s\S]*?<input type="number"[^>]*value="150000"[^>]*min="1"/);
  assert.match(html, /name="setting" value="llmRouter\.defaultModel"/, "Standardmodell im LLM-Tasks-Panel");
  assert.match(html, /<option value="anthropic\/haiku">haiku · anthropic\/haiku · fast †<\/option>/, "Katalog mit Freigabe-Marke");
  assert.match(html, /<h3>Style Directive<\/h3>/);
  assert.equal((html.match(/value="setting\.set"/g) || []).length, DASHBOARD_SETTINGS.filter((setting) => !setting.guarded && !setting.fixed).length, "ein Formular je Einstellung ohne die geschützten (7.25.4: nur mit operator.admin) und die festen");
  const readonly = await render({}, false);
  assert.doesNotMatch(readonly, /value="setting\.set"/);
  assert.match(readonly, /<select[^>]*name="value"[^>]*disabled/);
});

// Die zwei Recall-Regler. Belegt sind sie nicht: die LOCOMO-Laeufe vom
// 20.09.2026 massen 89,2 % Belegquote bei topN 15 mit 40 Kandidaten, aber
// nie einen anderen Punkt im Feld. Der Bereich zwischen 40 und 100
// Kandidaten ist unbetreten, und genau dafuer sind die Regler da.
test("die Recall-Regler liegen auf der Recall-Karte und spiegeln den Code-Standard", () => {
  for (const id of ["recall.candidateTopK", "recall.maxPromptMemories"]) {
    const setting = dashboardSetting(id);
    assert.ok(setting, `${id} fehlt in der Tabelle`);
    assert.equal(setting.card, "recall", `${id} gehoert auf die Recall-Karte`);
    assert.equal(setting.type, "number");
    assert.equal(setting.min, 5, `${id}: Untergrenze`);
    assert.equal(setting.max, 100, `${id}: Obergrenze, die harte Klemme der Pipeline`);
    assert.equal(setting.integer, true, `${id}: nur ganze Zahlen`);
    // Sonst zeigt die unkonfigurierte Karte eine andere Zahl an, als die
    // Pipeline rechnet.
    assert.equal(setting.defaultValue, schemaNode(setting.path).default, `${id}: Vorgabe weicht vom Schema-Standard ab`);
  }
});

test("die Recall-Regler nehmen 5 bis 100 und sonst nichts", () => {
  for (const id of ["recall.candidateTopK", "recall.maxPromptMemories"]) {
    const setting = dashboardSetting(id);
    for (const bad of ["4", "101", "0", "-1", "12.5", "abc", ""]) {
      assert.equal(parseSettingValue(setting, bad).ok, false, `${id}: ${bad} haette abgelehnt werden muessen`);
    }
    for (const good of ["5", "40", "100"]) {
      assert.equal(parseSettingValue(setting, good).ok, true, `${id}: ${good} haette angenommen werden muessen`);
    }
  }
});

test("beide Recall-Regler erscheinen als Formular im Webinterface", async () => {
  const html = await render({ recall: { candidateTopK: 70, maxPromptMemories: 15 } }, true);
  assert.match(html, /name="setting" value="recall\.candidateTopK"[\s\S]*?<input type="number"[^>]*value="70"[^>]*min="5"[^>]*max="100"/);
  assert.match(html, /name="setting" value="recall\.maxPromptMemories"[\s\S]*?<input type="number"[^>]*value="15"[^>]*min="5"[^>]*max="100"/);
});

test("die Verkettung hat einen Fristregler und eine Betriebsart auf der Recall-Karte", async () => {
  const timeout = dashboardSetting("recall.supersession.timeoutMs");
  const mode = dashboardSetting("recall.supersession.mode");
  assert.equal(timeout.card, "recall");
  assert.equal(mode.card, "recall");
  assert.equal(timeout.defaultValue, schemaNode(timeout.path).default);
  assert.equal(timeout.max, schemaNode(timeout.path).maximum);
  assert.equal(timeout.min, 10);
  assert.deepEqual(mode.values, schemaNode(mode.path).enum);
  const html = await render({}, true);
  assert.match(html, /name="setting" value="recall\.supersession\.timeoutMs"[\s\S]*?<input type="range"[^>]*value="150"[^>]*min="10"[^>]*max="2000"[^>]*step="1"/);
  assert.match(html, /<output[^>]*>150 ms<\/output>/);
  assert.match(html, /name="setting" value="recall\.supersession\.mode"[\s\S]*?<option value="off" selected>off<\/option><option value="shadow">shadow<\/option><option value="on">on<\/option>/);
  assert.match(html, /Supersession lookup is off/);
  assert.doesNotMatch(html, /Supersession since gateway start/);
  const output = { value: "150 ms" };
  let updateValue;
  const slider = { value: "151", addEventListener(event, callback) {
    assert.equal(event, "input");
    updateValue = callback;
  } };
  const form = {
    querySelector: (selector) => selector === 'input[type="range"]' ? slider : output,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1], {
    document: { getElementById: () => null, querySelectorAll: () => [form] },
  });
  updateValue();
  assert.equal(output.value, "151 ms");
  const readonly = await render({}, false);
  assert.match(readonly, /<input type="range"[^>]*disabled/);
  assert.doesNotMatch(readonly, /name="setting" value="recall\.supersession\./);
  const legacy = await render({ recall: { supersession: { timeoutMs: 5 } } }, true);
  assert.match(legacy, /Running now: 5 ms/);
});

test("Verkettung speichert über den Host-Writer nur mit voller Schreibfreigabe und gültigen Werten", async () => {
  const draft = host({ recall: { supersession: { minConfidence: 0.95 }, candidateTopK: 25 } });
  const reloadModes = [];
  const setSetting = mutatorFor(draft, {
    api: { runtime: { config: { async mutateConfigFile(request) {
      reloadModes.push(request.afterWrite.mode);
      return request.mutate(draft);
    } } } },
  });
  const change = (key, value, mode = "all") => applyControlUiWriteAction({
    action: "setting.set", mode, deps: { setSetting },
    form: new URLSearchParams({ setting: `recall.supersession.${key}`, value }),
  });
  for (const mode of ["off", "reranker"]) {
    assert.equal((await change("timeoutMs", "150", mode)).code, "denied_mode");
    assert.equal((await change("mode", "on", mode)).code, "denied_mode");
  }
  for (const invalid of ["9", "2001", "12.5", "1e2", "", "oops"]) {
    assert.equal((await change("timeoutMs", invalid)).code, "denied_value");
  }
  assert.equal((await change("mode", "auto")).code, "denied_value");
  for (const value of ["10", "151", "2000"]) assert.equal((await change("timeoutMs", value)).code, "setting_saved");
  assert.equal((await change("mode", "shadow")).code, "setting_saved");
  const tokens = createFormTokenStore();
  const handler = createControlUiHttpHandler({
    getProjection: async () => buildControlPlaneProjection(),
    write: { mode: "all", tokens, applyAction: (request) => applyControlUiWriteAction({ ...request, deps: { setSetting } }) },
  });
  const token = tokens.issue();
  const send = async (formToken, value) => {
    const form = new URLSearchParams({ via: "fetch", action: "setting.set", form_token: formToken,
      setting: "recall.supersession.timeoutMs", value });
    const response = { setHeader() {}, end() {} };
    await handler(postForm(form), response); // 7.25.4: state changes are POST only
    assert.equal(response.statusCode, 204);
  };
  await send("x".repeat(43), "180");
  await send(token, "190");
  await send(token, "200");
  assert.deepEqual(reloadModes, ["auto", "auto", "auto", "auto", "auto"]);
  assert.deepEqual(draft.plugins.entries["memory-lancedb-namespaced"].config.recall, {
    supersession: { minConfidence: 0.95, timeoutMs: 190, mode: "shadow" }, candidateTopK: 25,
  });
});

test("N60-H-9 the evening session displays the inherited morning value until explicitly overridden", () => {
  const setting = dashboardSetting("obsidianBridge.eveningReview.session");
  for (const session of [undefined, "isolated", "current"]) {
    const raw = { obsidianBridge: { morningReview: { session: "current" }, eveningReview: session ? { session } : {} } };
    for (const cfg of [raw, resolveEffectiveConfig(raw)]) assert.equal(settingValue(cfg, setting), session ?? "current");
  }
});

test("U5-9 evening delivery displays the inherited morning value until explicitly overridden", () => {
  const setting = dashboardSetting("obsidianBridge.eveningReview.delivery");
  for (const delivery of [undefined, "announce", "silent"]) {
    const raw = { obsidianBridge: { morningReview: { delivery: "silent" }, eveningReview: delivery ? { delivery } : {} } };
    for (const cfg of [raw, resolveEffectiveConfig(raw)]) {
      assert.equal(settingValue(cfg, setting), delivery ?? "silent");
    }
  }
});
