// 7.26.0: Zusatzaufrufe der Chat-Befehle (Abfrage-Zusammenfassung von /memory,
// Wiki-Antwort) folgen der Stufe des Agenten. Unter aware und accurate laeuft
// kein LLM-Aufruf ("ohne Zusatzkosten"); ab active und ohne Stufe wie bisher.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";

import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const routing = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix: (value) => ({ baseSessionKey: value, threadId: "" }),
  normalizeOptionalAccountId: (value) => (typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined),
  normalizeMessageChannel: (value) => (typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined),
  isIncognitoSessionKey: () => false,
});
const vector = () => Array(384).fill(0.1);

async function setup(t, experience) {
  const baseDbPath = makeTempDir("xp-cmd-llm-");
  const originalPassage = LocalTransformersEmbeddingProvider.prototype.embedPassage;
  const originalQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
  LocalTransformersEmbeddingProvider.prototype.embedPassage = async () => vector();
  LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => vector();
  const commands = [];
  const toolFactories = [];
  const services = [];
  const hooks = new Map();
  const llmCalls = [];
  const api = {
    pluginConfig: {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: false, autoRecall: false, neo: { enabled: false }, obsidianBridge: { enabled: false },
      featureCronSetup: { auto: false }, gc: { enabled: false }, emotion: { t3: { enabled: false } },
      merging: { enabled: true, model: "blocked/merging-model" },
      ...(experience ? { experience } : {}),
    },
    logger: { debug() {}, error() {}, info() {}, warn() {} },
    runtime: {
      llm: { async complete(params) { llmCalls.push(params); return { text: "A compact summary of the topic.", provider: "g", model: "g", usage: {} }; } },
      agent: { async resolveAgentWorkspaceDir() { return baseDbPath; }, session: { async getSessionEntry() { return null; } } },
    },
    resolvePath: (value) => value,
    registerCommand: (command) => commands.push(command),
    registerTool: (factory) => toolFactories.push(factory),
    registerService: (service) => services.push(service),
    on: (name, handler) => { if (!hooks.has(name)) hooks.set(name, []); hooks.get(name).push(handler); },
  };
  const plugin = await import(`../index.js?xp-cmd-llm=${Date.now()}-${Math.random()}`);
  plugin.default.register(api, { importRouting: async () => routing });
  t.after(async () => {
    await Promise.all((hooks.get("gateway_stop") || []).map((handler) => handler({}, {})));
    await Promise.all(services.map((service) => service?.stop?.()));
    LocalTransformersEmbeddingProvider.prototype.embedPassage = originalPassage;
    LocalTransformersEmbeddingProvider.prototype.embedQuery = originalQuery;
    rmSync(baseDbPath, { recursive: true, force: true });
  });
  const commandCtx = (args, agentId = "xp-agent") => ({
    args, agentId, senderId: "owner", channel: "telegram", accountId: "default",
    sessionKey: `agent:${agentId}:main`, from: "telegram:chat-a", to: "telegram:chat-a", config: {},
    getCurrentConversationBinding: () => null, runtimeContext: { llm: api.runtime.llm },
  });
  return { api, commands, toolFactories, llmCalls, commandCtx, baseDbPath, command: (name) => commands.find((c) => c.name === name) };
}

const LONG = "search topic. ".repeat(600);

test("/memory query summary: without a level the LLM summarises a long query", async (t) => {
  const f = await setup(t, null);
  await f.command("memory").handler(f.commandCtx(LONG));
  assert.equal(f.llmCalls.filter((c) => c.purpose === "recall-query-summary").length, 1);
});

for (const level of ["aware", "accurate"]) {
  test(`/memory query summary: ${level} makes no LLM call`, async (t) => {
    const f = await setup(t, { level });
    const response = await f.command("memory").handler(f.commandCtx(LONG));
    assert.equal(f.llmCalls.length, 0, JSON.stringify(response));
  });
}

for (const level of ["active", "alive"]) {
  test(`/memory query summary: ${level} keeps the LLM summary`, async (t) => {
    const f = await setup(t, { level });
    await f.command("memory").handler(f.commandCtx(LONG));
    assert.equal(f.llmCalls.filter((c) => c.purpose === "recall-query-summary").length, 1);
  });
}

test("/memory query summary: the level is per agent", async (t) => {
  const f = await setup(t, { level: "alive", agents: { "low-agent": "aware" } });
  await f.command("memory").handler(f.commandCtx(LONG, "low-agent"));
  assert.equal(f.llmCalls.length, 0);
  await f.command("memory").handler(f.commandCtx(LONG, "high-agent"));
  assert.equal(f.llmCalls.filter((c) => c.purpose === "recall-query-summary").length, 1);
});

async function wikiCalls(t, experience) {
  const f = await setup(t, experience);
  const agentId = "wiki-agent";
  const tools = f.toolFactories.flatMap((factory) => factory({ agentId, workspaceDir: f.baseDbPath, workspaceKey: "wiki-ws" }) || []);
  const store = tools.find((tool) => tool.name === "memory_store");
  await store.execute("s1", { text: "The deployment guide is published every Thursday by the platform team.", category: "fact" });
  f.llmCalls.length = 0;
  const response = await f.command("wiki").handler(f.commandCtx("deployment guide", agentId));
  return { f, response, wiki: f.llmCalls.filter((c) => c.purpose === "wiki").length };
}

test("/wiki answer: without a level the LLM synthesises the answer", async (t) => {
  const { wiki, response } = await wikiCalls(t, null);
  assert.equal(wiki, 1, JSON.stringify(response));
});

for (const level of ["aware", "accurate"]) {
  test(`/wiki answer: ${level} makes no LLM call and still lists the excerpts`, async (t) => {
    const { wiki, f, response } = await wikiCalls(t, { level });
    assert.equal(wiki, 0);
    assert.equal(f.llmCalls.length, 0);
    assert.match(response.text, /deployment guide|Thursday/i);
  });
}

test("/wiki answer: active keeps the LLM answer", async (t) => {
  const { wiki } = await wikiCalls(t, { level: "active" });
  assert.equal(wiki, 1);
});
