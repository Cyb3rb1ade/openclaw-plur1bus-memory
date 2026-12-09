import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createMemoryTurnRouteRegistry } from "../lib/memory-request-context.js";

// 7.26.0: OpenClaw 2026.12.4 registers the plugin twice per start and retires
// one registration; its close path used to empty the process-wide turn-route
// registry for the registration that keeps serving turns.
const routingCapability = Object.freeze({
  parseAgentSessionKey(value) { const m = /^agent:([^:]+):(.+)$/.exec(value); return m ? { agentId: m[1], rest: m[2] } : null; },
  parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
  normalizeOptionalAccountId(value) { return value || undefined; },
  normalizeMessageChannel(value) { return value || undefined; },
  isIncognitoSessionKey() { return false; },
});

function dispatch(sessionKey, runId, sender = "10000002") {
  const peer = sessionKey.split(":").pop();
  return {
    sessionKey,
    runId,
    originatingChannel: "telegram",
    originatingTo: peer,
    originatingAccountId: "default",
    ctx: { AgentId: "main", SessionKey: sessionKey, RunId: runId, AccountId: "default", SenderId: sender, Provider: "telegram", ChatId: peer, OriginatingTo: peer, CommandBody: "hallo" },
  };
}

const S1 = "agent:main:telegram:default:direct:10000002";
const S2 = "agent:main:telegram:default:direct:10000003";

describe("turn route registry ownership", () => {
  it("a retiring registration releases only its own tickets", () => {
    const registry = createMemoryTurnRouteRegistry({ routingCapability, now: () => 1000 });
    const retiring = registry.forOwner(Symbol("retiring"));
    const serving = registry.forOwner(Symbol("serving"));
    retiring.observeReplyDispatch(dispatch(S1, "run-1", "10000002"));
    serving.observeReplyDispatch(dispatch(S2, "run-2", "10000003"));
    assert.equal(registry.pendingCount(), 2);

    assert.equal(retiring.release(), 1);

    assert.equal(registry.pendingCount(), 1);
    const claimed = serving.claimForPrompt({ runId: "run-2", sessionKey: S2, sessionId: "s2" }, "turn-run", () => true);
    assert.ok(claimed, "the serving registration still claims its own ticket");
    assert.equal(retiring.claimForPrompt({ runId: "run-1", sessionKey: S1, sessionId: "s1" }, "turn-run", () => true), null);
  });

  it("a dispatch seen by both registrations survives the first one retiring", () => {
    const registry = createMemoryTurnRouteRegistry({ routingCapability, now: () => 1000 });
    const first = registry.forOwner(Symbol("first"));
    const second = registry.forOwner(Symbol("second"));
    first.observeReplyDispatch(dispatch(S1, "run-1"));
    second.observeReplyDispatch(dispatch(S1, "run-1"));
    assert.equal(registry.pendingCount(), 1);

    assert.equal(first.release(), 0, "co-owned ticket stays");
    assert.ok(second.claimForPrompt({ runId: "run-1", sessionKey: S1, sessionId: "s1" }, "turn-run", () => true));
    assert.equal(second.release(), 1, "the last owner takes the claimed ticket with it");
    assert.equal(registry.stateCounts().claimed, 0);
  });

  it("a claimed ticket outlives the claiming registration while its observer stays", () => {
    const registry = createMemoryTurnRouteRegistry({ routingCapability, now: () => 1000 });
    const gateway = registry.forOwner(Symbol("gateway"));
    const run = registry.forOwner(Symbol("run"));
    gateway.observeReplyDispatch(dispatch(S1, "run-1"));
    assert.ok(run.claimForPrompt({ runId: "run-1", sessionKey: S1, sessionId: "s1" }, "turn-run", () => true));
    run.release();
    assert.equal(registry.stateCounts().claimed, 1);
    // The claim is still recognised for the same run.
    assert.ok(gateway.claimForPrompt({ runId: "run-1", sessionKey: S1, sessionId: "s1" }, "turn-run", () => true));
  });

  it("releasing an owner never lifts a taint", () => {
    const registry = createMemoryTurnRouteRegistry({ routingCapability, now: () => 1000 });
    const a = registry.forOwner(Symbol("a"));
    const b = registry.forOwner(Symbol("b"));
    a.observeReplyDispatch(dispatch(S1, "run-1", "10000002"));
    b.observeReplyDispatch(dispatch(S1, "run-1", "99999999"));
    assert.equal(registry.stateCounts().tainted, 1);
    a.release();
    b.release();
    assert.equal(registry.stateCounts().tainted, 1);
    a.observeReplyDispatch(dispatch(S1, "run-2", "10000002"));
    assert.match(registry.lastObserve(S1), /session_tainted/);
  });

  it("clear() stays the process-wide reset and ownerless tickets are not owned", () => {
    const registry = createMemoryTurnRouteRegistry({ routingCapability, now: () => 1000 });
    const owner = registry.forOwner(Symbol("owner"));
    registry.observeReplyDispatch(dispatch(S1, "run-1"));
    owner.observeReplyDispatch(dispatch(S2, "run-2", "10000003"));
    assert.equal(owner.release(), 1);
    assert.equal(registry.pendingCount(), 1, "the ownerless ticket remains");
    owner.clear();
    assert.equal(registry.pendingCount(), 0);
    assert.equal(registry.releaseOwner(undefined), 0);
    assert.throws(() => registry.forOwner(null), TypeError);
  });
  it("a ticket observed without an owner view is never removed by releaseOwner", () => {
    const registry = createMemoryTurnRouteRegistry({ routingCapability, now: () => 1000 });
    registry.observeReplyDispatch(dispatch(S1, "run-1"));
    const retiring = registry.forOwner(Symbol("retiring"));
    retiring.observeReplyDispatch(dispatch(S2, "run-2", "10000003"));
    assert.equal(registry.pendingCount(), 2);
    retiring.release();
    assert.equal(registry.pendingCount(), 1, "only the owned ticket is removed");
  });
});
