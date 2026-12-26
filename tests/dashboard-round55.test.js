// Dashboard findings N55-H-1 to H-9: provider keys, drafts, request order, fixed settings and refusal texts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { mountPlur1busApp } from "../dist/control-ui/jev-key/app.js";
import { RPC_RESULTS_DE } from "../dist/control-ui/jev-key/catalog-de.js";
import { localizeRpcResult } from "../dist/control-ui/jev-key/i18n.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { DASHBOARD_SETTINGS, describeDashboardSettingsCatalog, parseSettingValue, pendingChanges, projectDashboardSettings } from "../lib/dashboard-settings.js";
import { normalizeRerankerConfig } from "../lib/providers/config-normalize.js";
import {
  applyControlUiWriteAction, createConfirmationStore, rerankerChoice, rerankerConfigPatch, rerankerKeyConfigured, writeResultText,
} from "../lib/setup/control-ui-write.js";
import { renderProjection } from "../lib/setup/control-ui/views.js";
import { classifyExperienceState, featureEnabled } from "../lib/setup/experience-levels.js";
import { projectExperienceCard } from "../lib/setup/experience-webui.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

const KEY_FIELDS = ["apiKey", "apiKeyRef", "apiKeyEnv"];

test("N55-H-1: a stored key never moves to another reranker provider", () => {
  const owners = {
    cohere: { provider: "cohere", model: "rerank-v3.5" }, jina: { provider: "jina", model: "jina-reranker-v2-base-multilingual" },
    voyage: { provider: "voyage", model: "rerank-2.5" }, remote: { provider: "remote", baseUrl: "https://own.example/rerank", protocol: "tei", model: "bge" },
  };
  const env = { cohere: "COHERE_API_KEY", jina: "JINA_API_KEY", voyage: "VOYAGE_API_KEY" };
  for (const [from, block] of Object.entries(owners)) {
    for (const to of ["cohere", "jina", "voyage"]) {
      if (from === to) continue;
      for (const key of [{ apiKey: "secret-value" }, { apiKeyRef: { source: "env", id: "OLD" } }, { apiKeyEnv: "OLD_KEY" }]) {
        const previous = { enabled: true, timeoutMs: 4000, ...block, ...key };
        const label = `${from} -> ${to} ${Object.keys(key)[0]}`;
        assert.equal(rerankerKeyConfigured({ reranker: previous }, {}, to), false, label);
        // Directly, and by way of "off" and a local model: the key still belongs to its old provider.
        const off = rerankerConfigPatch(rerankerChoice("disabled"), previous);
        const local = rerankerConfigPatch(rerankerChoice("local-bge"), previous);
        for (const [way, start] of [["direct", previous], ["off", off], ["local", local], ["off, local", rerankerConfigPatch(rerankerChoice("local-bge"), off)]]) {
          const next = rerankerConfigPatch(rerankerChoice(to), start);
          assert.equal(next.provider, to, `${label} ${way}`);
          assert.deepEqual(KEY_FIELDS.filter((field) => Object.hasOwn(next, field)), ["apiKeyEnv"], `${label} ${way}`);
          assert.equal(next.apiKeyEnv, env[to], `${label} ${way}`);
          for (const field of ["baseUrl", "protocol", "model"]) assert.equal(Object.hasOwn(next, field), false, `${label} ${way} ${field}`);
          assert.equal(next.timeoutMs, 4000, "unrelated tuning stays");
        }
      }
    }
  }
});

test("N55-H-1: the same provider keeps its key, also after off and local", () => {
  const previous = { provider: "jina", enabled: true, model: "jina-reranker-v2-base-multilingual", apiKey: "secret-value" };
  assert.equal(rerankerKeyConfigured({ reranker: previous }, {}, "jina"), true);
  for (const start of [previous, rerankerConfigPatch(rerankerChoice("disabled"), previous), rerankerConfigPatch(rerankerChoice("local-bge"), previous)]) {
    assert.equal(rerankerKeyConfigured({ reranker: start }, {}, "jina"), true);
    const next = rerankerConfigPatch(rerankerChoice("jina"), start);
    assert.equal(next.apiKey, "secret-value");
    assert.equal(next.enabled, true);
  }
});

test("N55-H-2: a hosted choice names its key variable, and the credentials table says when a variable is not used", () => {
  const next = rerankerConfigPatch(rerankerChoice("voyage"), { provider: "disabled", enabled: false });
  assert.equal(next.apiKeyEnv, "VOYAGE_API_KEY");
  const env = { VOYAGE_API_KEY: "voy-secret" };
  const credential = (reranker) => buildControlPlaneProjection({ config: { reranker }, env }).credentials.reranker;
  // A config written by hand: the runtime does not read the variable, and the page may not claim that it does.
  const byHand = { provider: "voyage", enabled: true };
  const saved = process.env.VOYAGE_API_KEY;
  process.env.VOYAGE_API_KEY = env.VOYAGE_API_KEY;
  try {
    assert.equal(normalizeRerankerConfig(byHand).enabled, false);
    assert.equal(normalizeRerankerConfig(next).enabled, true, "the switch takes effect");
  } finally {
    if (saved === undefined) delete process.env.VOYAGE_API_KEY; else process.env.VOYAGE_API_KEY = saved;
  }
  assert.deepEqual(credential(byHand), { status: "missing", source: "env_unused", path: "reranker.apiKeyEnv" });
  assert.equal(credential(next).status, "configured");
});

test("N55-H-2: switching the reranker off shows as pending although the provider stays in the file", () => {
  const running = { reranker: { provider: "cohere", enabled: true, apiKeyEnv: "COHERE_API_KEY" } };
  const off = { reranker: rerankerConfigPatch(rerankerChoice("disabled"), running.reranker) };
  assert.equal(off.reranker.enabled, false);
  assert.ok(pendingChanges(running, off).has("reranker"));
  assert.equal(pendingChanges(off, off).has("reranker"), false);
  assert.equal(pendingChanges({ reranker: { provider: "disabled" } }, off).has("reranker"), false);
});

test("N55-H-3: a vault in the workspaces list counts for the level and for the card", () => {
  const configured = (obsidianBridge) => ({ experience: { level: "alive" }, obsidianBridge });
  const features = (cfg) => ["obsidianBridge", "morningReview", "eveningReview"].map((id) => featureEnabled(cfg, "a1", id, { raw: cfg }));
  const vault = (cfg) => projectExperienceCard({ rawConfig: cfg, config: cfg, hostConfig: {}, capabilities: {} })
    .levels.find((level) => level.id === "alive").requires.find((entry) => entry.id === "vault").met;
  for (const [obsidianBridge, expected] of [
    [{ workspaces: [{ agentId: "a1", path: "/v/a1" }] }, true],
    [{ workspaces: [{ agentId: "a1", workspace: "/v/a1" }] }, true],
    [{ vaultPath: "/v" }, true],
    [{ workspaces: [] }, false],
    [{ workspaces: [{ agentId: "a1" }] }, false],
    [{}, false],
  ]) {
    const cfg = configured(obsidianBridge);
    assert.deepEqual(features(cfg), [expected, expected, expected], JSON.stringify(obsidianBridge));
    assert.equal(vault(cfg), expected, JSON.stringify(obsidianBridge));
    assert.equal(classifyExperienceState(cfg, "a1", { raw: cfg }).deviations.some((entry) => entry.reason === "requires-vault"), !expected);
  }
});

test("N55-H-7: settings the schema fixes are marked, refuse another value and are locked on both pages", () => {
  const schema = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8")).configSchema;
  const nodeOf = (path) => path.reduce((node, key) => node?.properties?.[key], schema);
  const constant = DASHBOARD_SETTINGS.filter((setting) => Object.hasOwn(nodeOf(setting.path) ?? {}, "const"));
  assert.ok(constant.length >= 4);
  assert.deepEqual(DASHBOARD_SETTINGS.filter((setting) => setting.fixed).map((setting) => setting.id), constant.map((setting) => setting.id));
  const catalog = new Map(describeDashboardSettingsCatalog().map((entry) => [entry.id, entry]));
  for (const setting of constant) {
    const only = nodeOf(setting.path).const;
    assert.equal(setting.defaultValue, only, setting.id);
    assert.equal(parseSettingValue(setting, String(!only)).ok, false, setting.id);
    assert.equal(parseSettingValue(setting, String(only)).ok, true, setting.id);
    assert.equal(catalog.get(setting.id).fixed, true, setting.id);
  }
  const html = renderProjection(
    { schemaVersion: 2, settings: projectDashboardSettings({}), featureCards: [{ id: "merging", label: "Merging", category: "consolidation" }] },
    0, { mode: "all", token: "t" },
  );
  const row = html.split('<div class="setting-row').find((part) => part.includes("Merge audit log"));
  assert.ok(row, "the row is on the page");
  assert.match(row, /is-fixed/);
  assert.match(row, /<select disabled/);
  assert.doesNotMatch(row, /type="submit"|data-auto-toggle/);
});

async function mount({ tab = "features", payload = buildRichMockPayload({ writeMode: "all", language: "en" }), onAction, status } = {}) {
  const mock = createMockHost({ canWrite: true, canAdmin: true, statusPayload: status ?? payload, locale: "en", ...(onAction ? { onAction, onAdminAction: onAction } : {}) });
  const listeners = [];
  mock.host.subscribe = (_kind, listener) => { listeners.push(listener); return () => {}; };
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab } });
  await flushMicrotasks();
  return {
    container, doc, mock, handle,
    reconnect: () => listeners.forEach((listener) => listener()),
    actions: () => mock.rpcCalls.filter((entry) => entry.params?.action).map((entry) => entry.params),
    input: (label) => container.querySelectorAll("input").find((node) => node.getAttribute("aria-label") === label),
    button: (text) => container.querySelectorAll("button").find((node) => node.textContent === text),
  };
}
const type = (node, value) => { node.value = value; node.dispatchEvent({ type: "input", target: node }); };
const inRow = (container, id) => container.querySelector(`[data-setting-id="${id}"]`);

test("N55-H-7: the native page locks a fixed setting for administrators too", async () => {
  const page = await mount();
  try {
    const row = inRow(page.container, "recall.decisionTrace.persist");
    assert.equal(row.querySelectorAll("button").find((node) => node.getAttribute("role") === "switch").disabled, true);
    assert.match(row.querySelector('[data-setting-fixed="true"]').textContent, /allows only this value/);
    assert.equal(inRow(page.container, "feature.decisionTrace").querySelector('[data-setting-fixed="true"]'), null);
  } finally { page.handle.dispose(); }
});

const TARGETS = [{ id: "jina-v5-nano-768", kind: "local", provider: "local-transformers", model: "jina", dimensions: 768, current: false }];
const reembedding = (extra = {}) => ({
  capabilities: { estimate: true, run: true, cleanup: true }, space: "text", targets: TARGETS, estimate: null, active: false, progress: null, migrations: [], ...extra,
});
async function mountEmbeddings(extra) {
  const payload = buildRichMockPayload({ writeMode: "all", language: "en" });
  payload.controlUi.reembedding = reembedding(extra);
  return mount({ tab: "embeddings", payload });
}

test("N55-H-4: estimate and plan use the target as typed, and the buttons follow", async () => {
  const estimate = { target: { provider: "openai-compatible", model: "m1", dimensions: 512 }, totals: { rows: 1 }, price: { known: false } };
  const page = await mountEmbeddings({ estimate });
  try {
    page.button("Own endpoint").click();
    await flushMicrotasks();
    assert.equal(page.button("Estimate").disabled, true, "no model yet");
    const url = page.container.querySelectorAll("input").find((node) => node.getAttribute("type") === "url");
    const model = page.input("Model");
    type(model, "m1");
    type(page.input("Dimensions"), "512");
    assert.equal(page.button("Estimate").disabled, false, "typing enables the button without leaving the field");
    assert.equal(page.button("Plan copy").disabled, false);
    type(page.input("Dimensions"), "1024");
    assert.equal(page.button("Plan copy").disabled, true, "the estimate is for another target");
    type(url, "https://embed.example.com/v1");
    assert.equal(page.input("Model"), model, "typing keeps the page");
    page.button("Estimate").click();
    await flushMicrotasks();
    assert.deepEqual(page.actions().at(-1), {
      action: "reembedding.estimate",
      payload: { provider: "openai-compatible", model: "m1", dimensions: 1024, base_url: "https://embed.example.com/v1" },
    });
  } finally { page.handle.dispose(); }
});

test("N55-H-4: the cleanup deletes with the grace period as typed, never with the default instead", async () => {
  const page = await mountEmbeddings({ cleanup: { dryRun: true, candidates: [{ generation: "g1", bytes: 1 }], candidateCount: 1, kept: {} } });
  try {
    const label = "Grace period (days)";
    const apply = () => page.container.querySelector('[data-reembedding-cleanup-controls="true"]').querySelectorAll("button")[1];
    const dialog = () => page.container.querySelector('[role="dialog"]');
    type(page.input(label), "90");
    apply().click();
    assert.match(dialog().textContent, /older than 90 days/);
    dialog().querySelectorAll("button").find((node) => node.textContent === "Confirm").click();
    await flushMicrotasks();
    assert.deepEqual(page.actions().at(-1), { action: "reembedding.cleanup", payload: { grace_days: "90", apply: "yes", acknowledge: "yes" } });
    const sent = page.actions().length;
    for (const unusable of ["", "1.5", "-1", "4000"]) {
      type(page.input(label), unusable);
      apply().click();
      page.container.querySelector('[data-reembedding-cleanup-controls="true"]').querySelectorAll("button")[0].click();
      await flushMicrotasks();
      assert.equal(dialog(), null, `"${unusable}"`);
      assert.equal(page.actions().length, sent, `"${unusable}"`);
    }
  } finally { page.handle.dispose(); }
});

const numberField = (container) => container.querySelectorAll("input").find((node) => node.getAttribute("type") === "number" && !node.disabled);

test("N55-H-5: typed values and the focus survive a refresh and a refused save; a saved value is no draft", async () => {
  let answer = { ok: false, code: "denied_value", message: "no" };
  const page = await mount({ onAction: async () => answer });
  try {
    const label = numberField(page.container).getAttribute("aria-label");
    const password = () => page.container.querySelectorAll("input").find((node) => node.getAttribute("type") === "password");
    const saved = page.input(label).value;
    type(password(), "jev-secret");
    page.input(label).focus();
    type(page.input(label), "77");
    page.reconnect();
    await flushMicrotasks();
    assert.equal(page.input(label).value, "77");
    assert.equal(password().value, "jev-secret");
    assert.equal(page.doc.activeElement, page.input(label), "the field that was edited has the focus again");

    const save = () => page.input(label).parentNode.querySelectorAll("button")[0].click();
    save();
    await flushMicrotasks();
    assert.equal(page.input(label).value, "77", "a refused value stays for correction");
    answer = { ok: true, code: "setting_saved", message: "ok" };
    save();
    await flushMicrotasks();
    assert.equal(page.input(label).value, saved, "after a save the server value leads");
    assert.equal(password().value, "jev-secret", "another field keeps its draft");
    password().dispatchEvent({ type: "keydown", key: "Enter" });
    await flushMicrotasks();
    assert.equal(page.actions().at(-1).payload.api_key, "jev-secret");
    assert.equal(password().value, "", "a stored key does not stay on the page");
  } finally { page.handle.dispose(); }
});

test("N55-H-6: after an action the page asks anew and drops an answer that is older", async () => {
  let health = "ready";
  let hold = false;
  const waiting = [];
  const status = () => {
    const payload = structuredClone(buildRichMockPayload({ writeMode: "all", language: "en" }));
    payload.status.memoryHealth.status = health;
    return hold ? new Promise((resolve) => waiting.push(() => resolve(payload))) : payload;
  };
  const page = await mount({ status, onAction: async () => { health = "failed"; return { ok: true, code: "setting_saved", message: "ok" }; } });
  const shown = () => page.container.querySelectorAll("span").find((node) => /pb-badge/.test(node.className)).textContent;
  try {
    const before = shown();
    hold = true;
    page.reconnect();
    await flushMicrotasks();
    assert.equal(waiting.length, 1);
    page.container.querySelectorAll("button").find((node) => node.getAttribute("role") === "switch" && !node.disabled).click();
    await flushMicrotasks();
    assert.equal(waiting.length, 2, "the action starts its own request");
    waiting[1]();
    await flushMicrotasks();
    const after = shown();
    assert.notEqual(after, before);
    waiting[0]();
    await flushMicrotasks();
    assert.equal(shown(), after, "the older answer changes nothing");
  } finally { page.handle.dispose(); }
});

test("N55-H-8: a refused switch names the open step", async () => {
  const refuse = async (error) => {
    const confirmations = createConfirmationStore();
    confirmations.remember("m1", "tok");
    return applyControlUiWriteAction({
      action: "reembedding.switch", form: new URLSearchParams({ migration: "m1" }), mode: "all", access: "admin",
      deps: { logger: { warn() {} }, audit: () => true, confirmations, migrationState: () => "ready_to_switch", switchReembedding: async () => { throw Object.assign(new Error("x"), error); } },
    });
  };
  for (const [error, code] of [
    [{ code: "neo_sidecar_pending" }, "denied_neo_open"], [{ code: "neo_sidecar_incomplete" }, "denied_neo_open"],
    ...["busy", "too_large", "timeout", "stopped", "failed"].map((name) => [{ code: `reembedding_catchup_${name}`, retryable: true }, "denied_catchup_open"]),
    [{ code: "reembedding_writes_pending", retryable: true }, "denied_writes_pending"],
    [{ code: "reembedding_source_changed", retryable: true }, "denied_catchup_open"],
    [{ code: "reembedding_source_changed" }, "denied_source_changed"],
    [{ code: "something_else" }, "failed"],
  ]) {
    assert.deepEqual(await refuse(error), { ok: false, code }, JSON.stringify(error));
    assert.ok(writeResultText(code), code);
    assert.ok(RPC_RESULTS_DE[code], code);
  }
});

test("N55-H-9: every result text is English on the English page", () => {
  for (const code of Object.keys(RPC_RESULTS_DE)) {
    const message = writeResultText(code);
    if (!message) continue;
    const shown = localizeRpcResult({ ok: true, code, message }, "en");
    assert.ok(shown.length > 5, code);
    assert.doesNotMatch(shown, /[äöüßÄÖÜ]|\b(?:der|die|das|wurde|nicht|ist|und)\b/, code);
    assert.equal(localizeRpcResult({ ok: true, code, message }, "de"), RPC_RESULTS_DE[code]);
  }
  assert.equal(localizeRpcResult({ ok: false, code: "unknown_code", message: "a / b" }, "en"), "a / b");
});

test("N62-A-6: a plan refused for duplicate ids names the reason", async () => {
  const deps = {
    logger: { warn() {} }, audit: () => true, nextMigrationId: () => "m1", confirmations: createConfirmationStore(),
    planReembedding: async () => { throw Object.assign(new Error("x"), { code: "reembedding_duplicate_ids" }); },
  };
  const result = await applyControlUiWriteAction({ action: "reembedding.plan", form: new URLSearchParams({ provider: "openai", model: "text-embedding-3-small", dimensions: "1536" }), mode: "all", access: "admin", deps });
  assert.deepEqual(result, { ok: false, code: "denied_duplicate_ids" });
  assert.ok(writeResultText(result.code));
  assert.ok(RPC_RESULTS_DE[result.code]);
});
