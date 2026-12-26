// Versand des Critical Push mit Knöpfen über den Telegram-Adapter, mit
// Rückfall auf die Textzustellung (7.16.10).
import assert from "node:assert/strict";
import { test } from "node:test";
import { deliverCriticalButtonPush } from "../lib/critical-button-delivery.js";
import { findFeatureCronDelivery } from "../lib/setup/feature-cron-plan.js";

const config = {};
const delivery = { channel: "telegram", to: "10000002", accountId: "default" };
const result = {
  pushMessages: [
    { id: "00000000-0000-4000-8000-000000047056", shortRef: "47056", text: "Text 1", buttonText: "Karte 1\nReferenz: 47056" },
    { id: "00000000-0000-4000-8000-0000000dd907", shortRef: "dd907", text: "Text 2", buttonText: "Karte 2\nReferenz: dd907" },
  ],
};

function adapterRecording({ failOn } = {}) {
  const sent = [];
  return {
    sent,
    loadAdapter: async (channel) => {
      assert.equal(channel, "telegram");
      return {
        async sendPayload(ctx) {
          if (failOn !== undefined && sent.length === failOn) throw new Error("telegram 429");
          sent.push(ctx);
          return { messageId: String(sent.length) };
        },
      };
    },
  };
}

test("sends one message per card to the agent's bound chat with two buttons each", async () => {
  const recorder = adapterRecording();
  const out = await deliverCriticalButtonPush({ agentId: "main", result, config, delivery, loadAdapter: recorder.loadAdapter });
  assert.deepEqual(out, { sent: 2, unsentTexts: [] });
  assert.equal(recorder.sent.length, 2);
  assert.equal(recorder.sent[0].to, "10000002");
  assert.equal(recorder.sent[0].accountId, "default");
  const buttons = recorder.sent[0].payload.channelData.telegram.buttons;
  assert.deepEqual(buttons[0].map((b) => b.callback_data), ["plurc:A:main:AAAAAAAAQACAAAAAAARwVg", "plurc:R:main:AAAAAAAAQACAAAAAAARwVg"]);
  assert.match(recorder.sent[1].payload.text, /Referenz: dd907/);
});

test("hands the unsent cards back as text when a send fails midway", async () => {
  const recorder = adapterRecording({ failOn: 1 });
  const out = await deliverCriticalButtonPush({ agentId: "main", result, config, delivery, loadAdapter: recorder.loadAdapter });
  assert.equal(out.sent, 1);
  assert.deepEqual(out.unsentTexts, ["Text 2"]);
  assert.equal(out.reason, "send_failed");
});

test("falls back to text without a telegram target or adapter", async () => {
  const noTarget = await deliverCriticalButtonPush({ agentId: "main", result, config, delivery: null, loadAdapter: adapterRecording().loadAdapter });
  assert.deepEqual(noTarget, { sent: 0, unsentTexts: ["Text 1", "Text 2"], reason: "no_telegram_target" });
  const noAccount = await deliverCriticalButtonPush({ agentId: "main", result, config, delivery: { channel: "telegram", to: "10000002" }, loadAdapter: adapterRecording().loadAdapter });
  assert.equal(noAccount.reason, "no_telegram_target");

  const noAdapter = await deliverCriticalButtonPush({ agentId: "main", result, config, delivery, loadAdapter: async () => undefined });
  assert.equal(noAdapter.reason, "adapter_unavailable");
  assert.deepEqual(noAdapter.unsentTexts, ["Text 1", "Text 2"]);

  const legacy = await deliverCriticalButtonPush({
    agentId: "main",
    result: { pushMessages: [{ shortRef: "47056", text: "Text 1" }] },
    config,
    delivery,
    loadAdapter: adapterRecording().loadAdapter,
  });
  assert.equal(legacy.reason, "not_buttonable");
});

test("finds the push target in the agent's own classify-recent cron and the bot in its bindings", async () => {
  const { findFeatureCronDelivery, boundTelegramAccountId } = await import("../lib/setup/feature-cron-plan.js");
  const job = (agentId, feature, to, extra = {}) => ({
    agentId,
    enabled: true,
    payload: { kind: "command", argv: ["/usr/bin/node", "/x/extensions/memory-lancedb-namespaced/scripts/run-feature-cron.mjs", "--agent", agentId, "--feature", feature] },
    delivery: { mode: "announce", channel: "telegram", to },
    ...extra,
  });
  const jobs = [
    job("main", "classify-recent", "10000002"),
    job("main", "afterthought", "999"),
    job("bernhardine", "classify-recent", "10000003"),
    job("heisenberg", "classify-recent", "10000004", { enabled: false }),
  ];
  assert.deepEqual(findFeatureCronDelivery(jobs, "main", "classify-recent"), { channel: "telegram", to: "10000002" });
  assert.deepEqual(findFeatureCronDelivery(jobs, "bernhardine", "classify-recent"), { channel: "telegram", to: "10000003" });
  assert.equal(findFeatureCronDelivery(jobs, "heisenberg", "classify-recent"), null, "disabled job is no target");
  assert.equal(findFeatureCronDelivery([...jobs, job("main", "classify-recent", "1")], "main", "classify-recent"), null, "disagreeing targets");
  const winJob = job("main", "classify-recent", "10000001");
  winJob.payload.argv[1] = "C:\\Users\\ops\\.openclaw\\extensions\\memory-lancedb-namespaced\\scripts\\run-feature-cron.mjs";
  assert.deepEqual(findFeatureCronDelivery([winJob], "main", "classify-recent"), { channel: "telegram", to: "10000001" });

  const cfg = { bindings: [
    { agentId: "main", match: { channel: "discord", accountId: "default" } },
    { agentId: "main", match: { channel: "telegram", accountId: "default" } },
    { agentId: "main", match: { channel: "telegram", accountId: "*" } },
    { agentId: "bernhardine", match: { channel: "telegram", accountId: "bernhardine" } },
  ] };
  assert.equal(boundTelegramAccountId("main", cfg), "default");
  assert.equal(boundTelegramAccountId("bernhardine", cfg), "bernhardine");
  assert.equal(boundTelegramAccountId("heisenberg", cfg), null);
});

test("V1-10 critical callbacks require a unique normalized Telegram binding", async () => {
  const { boundTelegramAccountId } = await import("../lib/setup/feature-cron-plan.js");
  for (const id of ["Work", "auto", "last"]) {
    const cfg = { bindings: [{ agentId: "main", match: { channel: "telegram", accountId: id } }] };
    assert.equal(boundTelegramAccountId("main", cfg), id.toLowerCase());
    cfg.channels = { telegram: { accounts: { [id.toLowerCase()]: {}, [id.toUpperCase()]: {} } } };
    assert.equal(boundTelegramAccountId("main", cfg), null);
  }
});

test("O-13 delivery warnings never log adapter or send error text", async () => {
  const warnings = [];
  const logger = { warn: (msg) => warnings.push(String(msg)) };
  const secret = "SECRET_MEMORY_EXCERPT_O13";
  const a = await deliverCriticalButtonPush({
    agentId: "main", result, config, delivery, logger,
    loadAdapter: async () => { throw new Error(secret); },
  });
  assert.equal(a.reason, "adapter_unavailable");
  const b = await deliverCriticalButtonPush({
    agentId: "main", result, config, delivery, logger,
    loadAdapter: async () => ({ async sendPayload() { throw new Error(secret); } }),
  });
  assert.equal(b.reason, "send_failed");
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every((line) => !line.includes(secret)));
});

test("N15-1-4 critical button delivery falls back to text when Telegram private inline buttons are disabled", async () => {
  let loaded = false;
  for (const telegram of [
    { capabilities: { inlineButtons: "off" } },
    { capabilities: { inlineButtons: "group" } },
    { capabilities: { inlineButtons: "off" }, accounts: { main: { capabilities: [] } } },
    { capabilities: ["reactions"] },
  ]) {
    const out = await deliverCriticalButtonPush({
      agentId: "main",
      result,
      config: { channels: { telegram } },
      delivery: { channel: "telegram", to: "10000001", accountId: "main" },
      loadAdapter: async () => { loaded = true; return { sendPayload: async () => {} }; },
    });
    assert.equal(out.sent, 0);
    assert.equal(out.reason, "inline_buttons_disabled");
    assert.equal(out.unsentTexts.length, result.pushMessages.length);
  }
  assert.equal(loaded, false);
});

test("N19-1-2 critical button delivery falls back to text for Telegram groups, topics, and handles", async () => {
  let loaded = false;
  for (const badDelivery of [
    { channel: "telegram", to: "-1001234567890", accountId: "default" },
    { channel: "telegram", to: "telegram:group:-1001234567890", accountId: "default" },
    { channel: "telegram", to: "55500111:topic:7", accountId: "default" },
    { channel: "telegram", to: "55500111", threadId: "7", accountId: "default" },
    { channel: "telegram", to: "@alice", accountId: "default" },
  ]) {
    const out = await deliverCriticalButtonPush({
      agentId: "main",
      result,
      config: { channels: { telegram: { capabilities: { inlineButtons: "all" } } } },
      delivery: badDelivery,
      loadAdapter: async () => { loaded = true; return { sendPayload: async () => {} }; },
    });
    assert.equal(out.sent, 0, badDelivery.to);
    assert.equal(out.reason, "no_telegram_dm_target", badDelivery.to);
    assert.deepEqual(out.unsentTexts, ["Text 1", "Text 2"], badDelivery.to);
  }
  assert.equal(loaded, false);
});

test("N20-1-3 findFeatureCronDelivery preserves threadId, rejects group:<positiveId>, and blocks critical button delivery on the live path", async () => {
  const makeJob = (delivery) => ({
    agentId: "main",
    enabled: true,
    payload: { message: "/plur1bus internal classify-recent" },
    delivery,
  });
  const threaded = findFeatureCronDelivery([
    makeJob({ mode: "announce", channel: "telegram", to: "55500111", threadId: "7", accountId: "default" }),
  ], "main", "classify-recent");
  assert.deepEqual(threaded, { channel: "telegram", to: "55500111", accountId: "default", threadId: "7" });

  // Competing jobs with different threadIds must not collapse into one delivery.
  assert.equal(findFeatureCronDelivery([
    makeJob({ mode: "announce", channel: "telegram", to: "55500111", threadId: "7", accountId: "default" }),
    makeJob({ mode: "announce", channel: "telegram", to: "55500111", threadId: "8", accountId: "default" }),
  ], "main", "classify-recent"), null);

  // Explicit group: prefix on a positive numeric Telegram ID is rejected instead of stripped into a DM.
  assert.equal(findFeatureCronDelivery([
    makeJob({ mode: "announce", channel: "telegram", to: "telegram:group:55500111", accountId: "default" }),
  ], "main", "classify-recent"), null);

  let loaded = false;
  const out = await deliverCriticalButtonPush({
    agentId: "main",
    result,
    config: { channels: { telegram: { capabilities: { inlineButtons: "all" } } } },
    delivery: threaded,
    loadAdapter: async () => { loaded = true; return { sendPayload: async () => {} }; },
  });
  assert.equal(out.sent, 0);
  assert.equal(out.reason, "no_telegram_dm_target");
  assert.deepEqual(out.unsentTexts, ["Text 1", "Text 2"]);
  assert.equal(loaded, false);
});

test("N26-1-1 critical button delivery treats not_sent, ok:false, and false receipts as send_failed with fallback texts", async () => {
  for (const receipt of [{ outcome: "not_sent" }, { ok: false }, false]) {
    let calls = 0;
    const out = await deliverCriticalButtonPush({
      agentId: "main",
      result,
      config: { channels: { telegram: { capabilities: { inlineButtons: "all" } } } },
      delivery: { channel: "telegram", to: "55500111", accountId: "default" },
      loadAdapter: async () => ({
        sendPayload: async () => {
          calls += 1;
          return calls === 1 ? { messageId: "m1" } : receipt;
        },
      }),
    });
    assert.equal(out.sent, 1, JSON.stringify(receipt));
    assert.equal(out.reason, "send_failed", JSON.stringify(receipt));
    assert.deepEqual(out.unsentTexts, ["Text 2"], JSON.stringify(receipt));
  }
});
