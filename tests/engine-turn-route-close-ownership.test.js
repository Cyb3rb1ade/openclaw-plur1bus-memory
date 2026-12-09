/**
 * 7.26.0: closing one engine (a retiring plugin registration) must not empty
 * the process-wide turn-route registry another engine still serves from.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { resetProcessSingleton } from "../lib/process-singleton.js";
import { SHARED_TURN_ROUTES_KEY } from "../lib/memory-request-context.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const routing = async () => ({
  parseAgentSessionKey(value) { const m = /^agent:([^:]+):(.+)$/.exec(value); return m ? { agentId: m[1], rest: m[2] } : null; },
  parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
  normalizeOptionalAccountId(value) { return value || undefined; },
  normalizeMessageChannel(value) { return value || undefined; },
  isIncognitoSessionKey() { return false; },
});

const config = (baseDbPath) => ({
  baseDbPath,
  embedding: { provider: "local-transformers", local: { dimensions: 384 } },
  autoCapture: false, autoRecall: true,
  neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
  merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
  temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
  runtime: { recallTimeoutMs: 10_000 },
});

function flatEmbedder() {
  const vector = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
  const one = async () => vector();
  return { embed: one, embedQuery: one, embedPassage: one, embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} };
}

function newEngine(prefix, { logger = { info() {}, warn() {}, error() {}, debug() {} }, capabilities } = {}) {
  const stateDir = makeTempDir(`${prefix}state-`);
  const baseDbPath = join(makeTempDir(`${prefix}root-`), "lancedb-namespaced");
  const host = createStubHost({
    stateDir,
    routing,
    workspaceDir: async (agentId) => {
      const dir = join(stateDir, "workspaces", agentId);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    logger,
    ...(capabilities ? { capabilities } : {}),
  });
  return createEngine(host, config(baseDbPath), { internals: { embeddings: flatEmbedder() } });
}

function dispatch(sessionKey, runId, peer) {
  return {
    sessionKey, runId, originatingChannel: "telegram", originatingTo: peer, originatingAccountId: "default",
    ctx: { AgentId: "main", SessionKey: sessionKey, RunId: runId, AccountId: "default", SenderId: peer, Provider: "telegram", ChatId: peer, OriginatingTo: peer, CommandBody: "hallo" },
  };
}

describe("engine close and the shared turn-route registry (7.26.0)", () => {
  afterEach(() => resetProcessSingleton(SHARED_TURN_ROUTES_KEY));

  it("closing a retiring engine keeps the serving engine's tickets", async () => {
    resetProcessSingleton(SHARED_TURN_ROUTES_KEY);
    const retiring = newEngine("t726-route-a-");
    const serving = newEngine("t726-route-b-");
    const retiringRoutes = await internalsOf(retiring).getMemoryTurnRoutes();
    const servingRoutes = await internalsOf(serving).getMemoryTurnRoutes();
    assert.ok(retiringRoutes && servingRoutes, "both engines reach the registry");

    servingRoutes.observeReplyDispatch(dispatch("agent:main:telegram:default:direct:10000003", "run-s", "10000003"));
    retiringRoutes.observeReplyDispatch(dispatch("agent:main:telegram:default:direct:10000002", "run-r", "10000002"));
    assert.equal(servingRoutes.pendingCount(), 2);

    await retiring.close({ budgetMs: 5_000 });

    assert.equal(servingRoutes.pendingCount(), 1, "only the retiring engine's ticket is gone");
    const claimed = servingRoutes.claimForPrompt(
      { runId: "run-s", sessionKey: "agent:main:telegram:default:direct:10000003", sessionId: "s" },
      "turn-run",
      () => true,
    );
    assert.ok(claimed, "the serving engine still claims its dispatch ticket");
    await serving.close({ budgetMs: 5_000 });
  });

  it("names the host registration mode in the registered log line", async () => {
    const lines = [];
    const logger = { info: (line) => lines.push(String(line)), warn() {}, error() {}, debug() {} };
    const discovery = newEngine("t726-mode-a-", { logger, capabilities: { registrationMode: "tool-discovery" } });
    const plain = newEngine("t726-mode-b-", { logger });
    const registered = lines.filter((line) => line.includes("memory-lancedb-namespaced: registered"));
    assert.equal(registered.length, 2);
    assert.match(registered[0], /, mode: tool-discovery\)$/);
    assert.doesNotMatch(registered[1], /mode:/);
    await discovery.close({ budgetMs: 5_000 });
    await plain.close({ budgetMs: 5_000 });
  });
});
