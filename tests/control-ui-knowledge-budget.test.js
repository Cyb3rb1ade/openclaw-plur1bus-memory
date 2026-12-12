import assert from "node:assert/strict";
import { test } from "node:test";

import { liveKnowledgeBudget, publishKnowledgeBudget } from "../engine/config/live-config.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { applyControlUiWriteAction, createFormTokenStore, createKnowledgeBudgetMutator, writeResultText } from "../lib/setup/control-ui-write.js";
import { registerControlUiRuntime } from "../lib/setup/control-ui-plugin-runtime.js";
import { renderProjection } from "../lib/setup/control-ui/views.js";
import { mountPlur1busApp } from "../dist/control-ui/jev-key/app.js";
import { RPC_RESULTS_DE } from "../dist/control-ui/jev-key/catalog-de.js";
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

const pluginId = "memory-lancedb-namespaced";
const hostConfig = {
  agents: { list: [{ id: "main", heartbeat: {} }, { id: "second" }, { id: "worker" }] },
  bindings: [{ agentId: "second" }],
};
const config = { schicht15: { minImportance: 0.8, knowledgeMaxTokens: 48000, agents: { second: { knowledgeMaxTokens: 64000 } } } };

function harness() {
  const snapshot = { ...hostConfig, plugins: { entries: { [pluginId]: { config: structuredClone(config) } } } };
  const draft = structuredClone(snapshot);
  const writes = [];
  const audit = [];
  const host = { runtime: { config: { current: () => snapshot } } };
  const setKnowledgeBudget = createKnowledgeBudgetMutator({
    api: { runtime: { config: { async mutateConfigFile({ afterWrite, mutate }) {
      mutate(draft);
      writes.push(afterWrite);
    } } } },
    readHost: () => snapshot.plugins.entries[pluginId].config,
    onWritten: publishKnowledgeBudget,
  });
  const deps = { setKnowledgeBudget, audit: (entry) => audit.push(entry) };
  const applyAction = (args) => applyControlUiWriteAction({ ...args, deps });
  const methods = new Map();
  registerControlUiRuntime({
    api: {
      registerGatewayMethod: (id, handler) => methods.set(id, handler),
      registerHttpRoute() {}, registerControlUiDescriptor() {},
    },
    getProjection: async () => ({}),
    write: { mode: "all", tokens: createFormTokenStore(), applyAction },
  });
  const rpc = async (tokens, agent = "main") => {
    let result;
    await methods.get("plur1bus.control.action")({
      params: { action: "knowledge.budget", payload: { agent, tokens } },
      respond: (_ok, response) => { result = response; },
    });
    return result;
  };
  return { host, snapshot, draft, writes, audit, rpc, applyAction };
}

test("write RPC validates the range, agent and mode before changing anything", async () => {
  const h = harness();
  for (const tokens of ["", " 4000", "4e3", -1, 3999, "128001", 4200.5, true, null]) {
    assert.equal((await h.rpc(tokens)).ok, false, String(tokens));
  }
  for (const id of ["worker", "unknown", "__proto__", "../main"]) assert.equal((await h.rpc(4000, id)).ok, false);
  for (const mode of ["off", "reranker"]) {
    const form = new URLSearchParams({ agent: "main", tokens: "4000" });
    assert.equal((await h.applyAction({ action: "knowledge.budget", mode, form })).code, "denied_mode");
  }
  assert.deepEqual(h.draft, h.snapshot);
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.audit, []);
});

test("one leaf, no reload, repeated writes and reset while the host snapshot lags", async () => {
  const h = harness();
  const read = () => liveKnowledgeBudget(h.host, "main", {});
  assert.deepEqual(read(), { cap: 48000, source: "global", fallbackModels: [] });
  assert.equal((await h.rpc("4000")).code, "knowledge_budget_saved");
  const expected = structuredClone(h.snapshot);
  expected.plugins.entries[pluginId].config.schicht15.agents.main = { knowledgeMaxTokens: 4000 };
  assert.deepEqual(h.draft, expected);
  assert.deepEqual(read(), { cap: 4000, source: "agent", fallbackModels: [] });
  assert.equal((await h.rpc(4000)).code, "knowledge_budget_unchanged");
  assert.equal((await h.rpc(128000)).code, "knowledge_budget_saved");
  assert.equal(read().cap, 128000);
  assert.equal((await h.rpc("inherit")).code, "knowledge_budget_reset");
  assert.deepEqual(read(), { cap: 48000, source: "global", fallbackModels: [] });
  assert.deepEqual(h.draft, h.snapshot);
  assert.deepEqual(h.writes.map((w) => w.mode), ["none", "none", "none"]);
  assert.equal(h.audit.length, 3);
  assert.equal(h.audit[0].tokens, "4000");
  assert.equal((await h.rpc("inherit", "second")).code, "knowledge_budget_reset");
  assert.equal(liveKnowledgeBudget(h.host, "second", {}).source, "global");
  h.snapshot.plugins.entries[pluginId].config.schicht15.agents.second.knowledgeMaxTokens = 9000;
  assert.equal(liveKnowledgeBudget(h.host, "second", {}).cap, 9000, "external change wins");
});

test("projection and SSR show the effective limit and its source only on chat rows", () => {
  const status = buildControlPlaneProjection({ config, hostConfig });
  assert.deepEqual(status.chatModels.agents.map((a) => [a.id, a.knowledgeBudget]), [
    ["main", { cap: 48000, source: "global", capacityChars: 80869, fallbackModels: [] }],
    ["second", { cap: 64000, source: "agent", capacityChars: 108695, fallbackModels: [] }],
  ]);
  const render = (s, write) => renderProjection(s, Date.now(), write, {}, () => "");
  const html = render(status, { mode: "all", token: "tok", result: "", nonce: "n" });
  assert.match(html, /48000 tokens \(global\) · 80869 characters per call/);
  assert.match(html, /64000 tokens \(agent\) · 108695 characters per call/);
  assert.match(html, /value="knowledge.budget"/);
  assert.match(html, /name="tokens" min="4000" max="128000"/);
  assert.match(html, /value="inherit"/);
  const readonly = render(buildControlPlaneProjection({ hostConfig }), null);
  assert.match(readonly, /32000 tokens \(default\) · 53043 characters per call/);
  assert.doesNotMatch(readonly, /value="knowledge.budget"/);
});

test("the German app submits the edited number through the normal write RPC", async () => {
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const statusPayload = buildRichMockPayload({ language: "de" });
  statusPayload.status.chatModels.agents[0].knowledgeBudget = { cap: 32000, source: "default", capacityChars: 53043, fallbackModels: ["provider/alpha", "provider/beta"] };
  const mock = createMockHost({ locale: "de-DE", statusPayload, onAction: async () => ({ ok: true, code: "knowledge_budget_saved" }) });
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "models" } });
  try {
    await flushMicrotasks();
    const card = container.querySelector('[data-knowledge-budget="main"]');
    assert.match(card.textContent, /32000 Token \(Standard\) · 53043 Zeichen je Aufruf/);
    assert.match(card.textContent, /Ausweichmodelle · provider\/alpha → provider\/beta/);
    const input = card.querySelector("input");
    input.value = "52000";
    card.querySelector("button").click();
    await flushMicrotasks();
    const request = mock.rpcCalls.find((call) => call.params?.action === "knowledge.budget");
    assert.equal(request.method, "plur1bus.control.action");
    assert.deepEqual(request.params.payload, { agent: "main", tokens: "52000" });
  } finally { handle.dispose(); }
});

test("budget labels and RPC results exist in German and English", () => {
  for (const key of ["knowledgeLimit", "knowledgeEffective", "knowledgeAgent", "knowledgeGlobal", "knowledgeDefault", "knowledgeInherit", "knowledgeHelp", "knowledgeFallbacks", "knowledgeNoFallbacks"]) {
    for (const lang of ["en", "de"]) assert.notEqual(createTranslator(lang).t(key), key);
  }
  for (const suffix of ["saved", "reset", "unchanged"]) {
    const code = "knowledge_budget_" + suffix;
    assert.ok(writeResultText(code) && RPC_RESULTS_DE[code]);
  }
});

test("SSR lists inherited and overridden knowledge models in order, without editable fields", () => {
  const schicht15 = { model: "p/main", knowledgeFallbackModels: ["p/main", "p/one", "p/two", "p/one"],
    agents: { second: { knowledgeFallbackModels: ["p/agent"] } } };
  const status = buildControlPlaneProjection({ config: { schicht15 }, hostConfig });
  const html = renderProjection(status, Date.now(), null, {}, () => "");
  assert.match(html, /Fallback models · p\/one → p\/two/);
  assert.match(html, /Fallback models · p\/agent/);
  assert.doesNotMatch(html, /name="knowledgeFallbackModels"/);
});
