// 7.26.0: JEV-Emotion folgt der Stufe je Agent. Der echte before_prompt_build-Hook
// ruft den Assessor (hier: den Decision-Modell-Endpunkt per fetch) unter aware und
// accurate nicht auf; ab active, ohne Stufe und mit Decision-Modell schon.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";

import plugin from "../index.js";
import { makeTempDir } from "./helpers/temp-dir.js";

async function promptUnder(t, experience) {
  const root = makeTempDir("xp-jev-");
  const hooks = new Map();
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    const answers = Object.fromEntries(Object.keys(request.questions).map((key) => [key, key.endsWith("_source") ? { choice: "own", confidence: 0.9 } : { score: 2, confidence: 0.9 }]));
    return { ok: true, json: async () => ({ answers }) };
  };
  const api = {
    pluginConfig: {
      baseDbPath: root,
      embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: false, autoRecall: false, neo: { enabled: false }, obsidianBridge: { enabled: false }, gc: { enabled: false },
      captureChunkingJev: { apiKey: "offline-test-only" },
      emotion: { jev: { enabled: true, agents: { main: true }, mode: "active" } },
      ...(experience ? { experience } : {}),
    },
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    resolvePath: (value) => value, registerTool() {}, registerCommand() {}, registerService() {},
    on(name, handler, options) { if (!hooks.has(name)) hooks.set(name, []); hooks.get(name).push({ handler, priority: options?.priority || 0 }); },
  };
  plugin.register(api, {
    importRouting: async () => ({
      isIncognitoSessionKey: () => false,
      parseAgentSessionKey: (value) => { const m = /^agent:([^:]+):(.+)$/.exec(value); return m ? { agentId: m[1], rest: m[2] } : null; },
      parseThreadSessionSuffix: (value) => ({ baseSessionKey: value, threadId: "" }),
      normalizeOptionalAccountId: (value) => value,
      normalizeMessageChannel: (value) => value,
    }),
  });
  t.after(async () => {
    for (const { handler } of hooks.get("gateway_stop") || []) await handler({}, {});
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  });
  const ctx = { agentId: "main", sessionKey: "agent:main:telegram:fixture", sessionId: "session-fixture", runId: "run-fixture", workspaceDir: root };
  const event = { currentUserMessage: "Ja", currentUserMessageId: "fixture-input", prompt: "Ja" };
  const results = [];
  for (const { handler } of [...(hooks.get("before_prompt_build") || [])].sort((a, b) => b.priority - a.priority)) results.push(await handler(event, ctx));
  return { requests, injected: results.some((result) => result?.prependContext?.includes("<jev-emotion>")) };
}

test("jev emotion: without a level the assessor runs as before", async (t) => {
  const run = await promptUnder(t, null);
  assert.equal(run.requests.length, 1);
  assert.equal(run.injected, true);
});

for (const level of ["aware", "accurate"]) {
  test(`jev emotion: ${level} does not call the assessor and injects no mood block`, async (t) => {
    const run = await promptUnder(t, { level });
    assert.equal(run.requests.length, 0);
    assert.equal(run.injected, false);
  });
}

for (const level of ["active", "alive"]) {
  test(`jev emotion: ${level} calls the assessor when the decision model is configured`, async (t) => {
    const run = await promptUnder(t, { level });
    assert.equal(run.requests.length, 1);
    assert.equal(run.injected, true);
  });
}

test("jev emotion: a per-agent row decides, not the global level", async (t) => {
  assert.equal((await promptUnder(t, { level: "alive", agents: { main: "accurate" } })).requests.length, 0);
  assert.equal((await promptUnder(t, { level: "aware", agents: { default: "active" } })).requests.length, 1);
});
