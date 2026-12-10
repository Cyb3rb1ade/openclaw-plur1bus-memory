import test from "node:test";
import assert from "node:assert/strict";
import { createDecisionClient } from "../lib/decision/client.js";
import { createJevEmotionAssessor } from "../lib/jevEmotion.js";
import { createReminderDecisionController } from "../adapter/openclaw/register-local-decision.js";
import { decisionHostHash, classifyIpAddress, checkDecisionUrl } from "../lib/decision/url-policy.js";
import { writeResultText } from "../lib/setup/control-ui-write.js";
import { RPC_RESULTS_DE } from "../dist/control-ui/jev-key/catalog-de.js";
import { describeDecisionModel, renderDecisionLine } from "../lib/decision/describe.js";

const HOST = "dec.example.com";
const customCfg = { decisionModel: { provider: "custom", custom: { baseUrl: `https://${HOST}`, acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash(HOST) } } };
const question = { d0: { type: "choice", criteria: { a: "a" } } };

test("a hanging name lookup ends the custom request at its budget", async () => {
  const client = createDecisionClient({
    cfg: customCfg, env: {},
    fetchers: { resolveHost: () => new Promise(() => {}), hostFetch: async () => { throw new Error("must not connect"); } },
  });
  const result = await client.ask({ use: "recallFilter", state: "{}", questions: question, budgetMs: 40 });
  assert.equal(result.ok, false);
  assert.equal(result.fallback, "timeout");
});

test("a hanging secret reference ends the custom request at its budget", async () => {
  const cfg = structuredClone(customCfg);
  cfg.decisionModel.custom.apiKeyRef = "env:SOME_KEY";
  const client = createDecisionClient({
    cfg, env: {},
    fetchers: { resolveHost: async () => ["93.184.216.34"], resolveSecret: () => new Promise(() => {}), hostFetch: async () => { throw new Error("must not connect"); } },
  });
  const result = await client.ask({ use: "recallFilter", state: "{}", questions: question, budgetMs: 40 });
  assert.equal(result.fallback, "timeout");
});

test("reminders.decider local keeps chunking and emotion on TypeSafe", () => {
  const client = createDecisionClient({
    cfg: { reminders: { decider: "local" } }, env: { TYPESAFE_API_KEY: "ts-test-key" },
    localHandle: { ready: true, tryEndpoint: () => null, busy: () => false },
  });
  for (const use of ["emotion", "chunking"]) {
    const view = client.peek(use);
    assert.equal(view.route, "typesafe", use);
    assert.equal(view.available, true, use);
  }
});

test("the emotion assessor follows a live client and falls back to its own", async () => {
  const calls = [];
  const blocked = {
    peek: () => ({ available: false, reason: "egress-blocked" }),
    ask: async ({ use }) => { calls.push(use); return { ok: false, fallback: "egress-blocked", route: "custom" }; },
  };
  let live = blocked;
  const assess = createJevEmotionAssessor({ decisionCfg: {}, getClient: () => live });
  const first = await assess({ text: "Das freut mich sehr." });
  assert.equal(first.ok, false);
  assert.equal(first.reason, "egress_blocked");
  assert.deepEqual(calls, ["emotion"]);
  live = null;
  const second = await assess({ text: "Das freut mich sehr." });
  assert.equal(second.reason, "missing_key", "without a live client the client built at start answers");
  assert.deepEqual(calls, ["emotion"]);
});

test("set-custom rebuilds the block from the stored file state, not from the controller copy", async () => {
  const controller = createReminderDecisionController({
    cfg: {}, runtime: {}, env: {}, resolveHost: async () => ["93.184.216.34"],
    preparation: { status: () => ({ state: "missing" }), download: async () => {}, prepare: async () => ({}), remove: async () => {}, stop: async () => {} },
    supervisor: { select() {}, restart: () => false, snapshot: () => ({ state: "idle" }), stop: async () => {}, endpoint: async () => null },
  });
  // The file was edited by hand after the start: provider off and an acknowledgement for another host.
  const file = { decisionModel: { provider: "off", acknowledgeDataEgress: false } };
  const writer = async () => {};
  writer.updateDecisionModel = async update => (file.decisionModel = update(file.decisionModel));
  const set = await controller.applyAdmin({ operation: "set-custom", baseUrl: `https://${HOST}/`, model: "jev-latest" }, writer);
  assert.equal(set.ok, true);
  assert.equal(file.decisionModel.provider, "off", "the hand edit survives");
  assert.equal(file.decisionModel.custom.baseUrl, `https://${HOST}`);
});

test("the status line shows the TypeSafe host without waiting for an acknowledgement", () => {
  const cfg = { captureChunkingMode: "automatisch" };
  const client = createDecisionClient({ cfg, env: { TYPESAFE_API_KEY: "ts-test-key" } });
  const line = renderDecisionLine(describeDecisionModel({ cfg, env: { TYPESAFE_API_KEY: "ts-test-key" }, client }), "de");
  assert.match(line, /Aufteilung ja/);
  assert.match(line, /gehen an api\.typesafe\.ai/);
  assert.doesNotMatch(line, /noch nicht bestätigt|läuft wie bisher/);
  assert.doesNotMatch(renderDecisionLine(describeDecisionModel({ cfg, env: { TYPESAFE_API_KEY: "ts-test-key" }, client }), "en"), /not acknowledged yet/);
});

test("every decision result code has a German text in the SPA table", () => {
  const codes = ["decision_custom_saved", "decision_custom_cleared", "decision_egress_acknowledged", "decision_egress_revoked",
    "decision_value_refused", "decision_custom_not_configured", "reminder_custom_not_configured"];
  for (const code of codes) {
    assert.ok(writeResultText(code), `server text for ${code}`);
    assert.ok(RPC_RESULTS_DE[code], `German text for ${code}`);
    assert.doesNotMatch(RPC_RESULTS_DE[code], / \/ [A-Z]/, `${code} is German only`);
  }
});

test("metadata addresses and query strings are refused", () => {
  for (const address of ["100.100.100.200", "168.63.129.16", "192.0.0.192", "169.254.169.254"]) {
    assert.equal(classifyIpAddress(address), "forbidden", address);
    assert.equal(checkDecisionUrl(`http://${address}/`).ok, false, address);
  }
  assert.equal(classifyIpAddress("100.64.0.7"), "private", "other Tailnet addresses stay private");
  assert.deepEqual(checkDecisionUrl("https://decision.example/v1?token=abc"), { ok: false, reason: "invalid-url" });
  assert.equal(checkDecisionUrl("https://decision.example/v1").ok, true);
});
