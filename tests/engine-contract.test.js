/**
 * tests/engine-contract.test.js — the Engine surface against a stub host
 * (spec success criteria 1, 3; step 9 gates).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { defaultSharedMemoryMode } from "../lib/shared-memory-pool.js";
import { readRuntimeSources } from "./helpers/runtime-sources.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const config = (baseDbPath) => ({
  baseDbPath,
  embedding: { provider: "local-transformers", local: { dimensions: 384 } },
  reranker: { enabled: false },
  autoCapture: false, autoRecall: true,
  neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
  merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
  temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
  runtime: { recallTimeoutMs: 10_000 },
});

function hangingEmbedder(probe) {
  const hang = (_text, options = {}) => new Promise((_, reject) => {
    probe.calls += 1;
    options.signal?.addEventListener("abort", () => { probe.abortedAt = Date.now(); reject(options.signal.reason); }, { once: true });
  });
  return { embed: hang, embedQuery: hang, embedPassage: hang, embedBatch: async () => [], shutdown: async () => {} };
}

// A fixed 384-dimension vector: the stub-host engine never loads a real model.
function flatEmbedder() {
  const vector = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
  const one = async () => vector();
  return { embed: one, embedQuery: one, embedPassage: one, embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} };
}

const principal = { agentId: "agent-a", workspace: "workspace:v1:main", channel: "telegram", accountId: "default", chat: { id: "c1", kind: "direct" }, trust: "inferred" };
const provedPrincipal = { ...principal, trust: "proved" };
const agent = { origin: "user", background: false };

describe("Engine", () => {
  it("reports contract 1.13.0, 20 jobs, the tools and a status", async () => {
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ec-state-") }), config(makeTempDir("ec-db-")));
    assert.equal(engine.contract, "1.19.0");
    assert.equal(engine.jobs.list().length, 20);
    assert.deepEqual(engine.tools.map((t) => t.name).sort(), ["knowledge_update", "memory_expand", "memory_forget", "memory_recall", "memory_search", "memory_store"]);
    const status = await engine.status();
    assert.equal(status.contract, "1.19.0");
    assert.deepEqual(status.jobs, { ledger: "ok", agents: [] });
    assert.equal(status.models.embedder.state, "loading");
    assert.equal(status.models.reranker.state, "disabled");
    assert.equal(status.journal, null);
    assert.deepEqual(status.sharedMemory, defaultSharedMemoryMode() === "unavailable"
      ? { supported: false, mode: "unavailable", reason: "platform" }
      : { supported: true, mode: defaultSharedMemoryMode() });
    assert.ok(engine.systemSupplement().length >= 1);
    await engine.close({ budgetMs: 5_000 });
  });

  it("recall() aborted at 100 ms cancels the embedder and resolves within 50 ms (criterion 3)", async (t) => {
    // Proved by ordering, not wall clock (Windows round 4). The old version
    // armed AbortSignal.timeout(100) before recall() and then required the
    // embedder to have been entered by then and recall() to settle <= 50 ms
    // after the abort. On a loaded runner the engine's first-recall setup
    // (store open, workspace resolution) can outlast 100 ms, so the abort
    // landed before the embedder (windows-2025 tc6: probe.calls 0; also seen
    // on Linux under load). Now:
    //  - the abort is fired from inside the embedder, so it always lands
    //    while the embedder is pending (the "at 100 ms" point of criterion 3
    //    is "mid-embedding", which this pins exactly);
    //  - timers are frozen (mock setTimeout/setInterval) from the moment the
    //    embedder is entered until recall() settles, so no timer created
    //    after that point can fire, and the only earlier engine timer that
    //    could end a recall is the scheduler's 10 s budget, twice the 5 s
    //    real-timer ceiling. recall() can therefore only settle because the
    //    abort propagated. That is the property behind "within 50 ms" (no
    //    wait on anything but the abort), and it holds on every host. The
    //    ceiling is only reached on failure. (Freezing before recall() is not
    //    possible: the pre-embedding path itself yields through a timer.)
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const probe = { calls: 0, abortedAt: null };
    const order = [];
    const controller = new AbortController();
    let armed = false;
    const embeddings = hangingEmbedder(probe);
    const enter = embeddings.embedQuery;
    const abortWhileEmbedding = (text, options) => {
      const pending = enter(text, options);
      pending.catch(() => order.push("embedder-rejected"));
      order.push("embedder-entered");
      if (!armed) {
        armed = true;
        t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
        queueMicrotask(() => { order.push("abort"); controller.abort(); });
      }
      return pending;
    };
    embeddings.embed = abortWhileEmbedding;
    embeddings.embedQuery = abortWhileEmbedding;
    embeddings.embedPassage = abortWhileEmbedding;
    const host = createStubHost({ stateDir: makeTempDir("ec-state-"), workspaceDir: async () => makeTempDir("ec-ws-") });
    const engine = createEngine(host, config(makeTempDir("ec-db-")), { internals: { embeddings } });
    let ceiling;
    const result = await Promise.race([
      engine.recall({ query: "what happened while I was away", principal, agent, signal: controller.signal }).then((value) => { order.push("recall-settled"); return value; }),
      new Promise((resolve) => { ceiling = realSetTimeout(() => resolve("NOT_SETTLED"), 5_000); }),
    ]).finally(() => {
      realClearTimeout(ceiling);
      t.mock.timers.reset();
    });
    assert.notEqual(result, "NOT_SETTLED", `recall() did not settle on the abort alone (order: ${order.join(" > ")})`);
    assert.deepEqual(result.degraded, { reason: "aborted", capability: "recall" });
    assert.ok(probe.calls >= 1, "the embedder was reached");
    assert.ok(probe.abortedAt !== null, "the embedder saw its signal abort");
    const settledAt = order.indexOf("recall-settled");
    assert.ok(order.indexOf("embedder-entered") < order.indexOf("abort"), `order: ${order.join(" > ")}`);
    assert.ok(order.indexOf("abort") < order.indexOf("embedder-rejected"), `order: ${order.join(" > ")}`);
    assert.ok(order.indexOf("embedder-rejected") < settledAt, `order: ${order.join(" > ")}`);
    await engine.close({ budgetMs: 5_000 });
  });

  it("recall() never throws: a missing signal and a bad principal come back degraded", async () => {
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ec-state-") }), config(makeTempDir("ec-db-")));
    assert.equal((await engine.recall({ query: "x", principal, agent })).degraded.reason, "invalid-query");
    assert.equal((await engine.recall({ query: "x", principal: { ...principal, agentId: "../etc" }, agent, signal: AbortSignal.timeout(1_000) })).degraded.reason, "invalid-query");
    await engine.close({ budgetMs: 5_000 });
  });

  it("recall() with a proved Principal returns a RecallResult and emits recall.completed", async () => {
    const host = createStubHost({ stateDir: makeTempDir("ec-state-") });
    const engine = createEngine(host, config(makeTempDir("ec-db-")), { internals: { embeddings: flatEmbedder() } });
    const seen = [];
    const subscription = engine.events.on("recall.completed", (payload) => seen.push(payload));
    const result = await engine.recall({ query: "what did we decide about the roadmap", principal: provedPrincipal, agent, signal: AbortSignal.timeout(8_000) });
    assert.ok(Array.isArray(result.blocks));
    assert.equal(result.degraded, null);
    assert.equal(typeof result.capChars, "number");
    assert.equal(typeof result.timing.totalMs, "number");
    assert.ok(Array.isArray(result.deferrals));
    for (const block of result.blocks) assert.equal(block.chars, block.text.length);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].agentId, "agent-a");
    subscription.dispose();
    await engine.recall({ query: "a second question for the store", principal: provedPrincipal, agent, signal: AbortSignal.timeout(8_000) });
    assert.equal(seen.length, 1, "a disposed listener hears nothing");
    await engine.close({ budgetMs: 5_000 });
  });

  it("jobs.run returns a JobRun and checkpoint returns a CheckpointResult", async () => {
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ec-state-"), clock: () => 5 }), config(makeTempDir("ec-db-")));
    const run = await engine.jobs.run("gc-run", "agent-a", { trigger: "harness" });
    assert.equal(run.job, "gc-run");
    assert.equal(run.trigger, "harness");
    assert.ok(["skipped", "completed", "failed"].includes(run.outcome));
    const history = await engine.jobs.history("agent-a", { job: "gc-run" });
    assert.equal(history[0].runId, run.runId);
    const cp = await engine.checkpoint("agent-a", "session-end");
    assert.deepEqual([cp.agentId, cp.reason, cp.written], ["agent-a", "session-end", true]);
    await assert.rejects(() => engine.checkpoint("agent-a", "reboot"), /unknown checkpoint reason/);
    await assert.rejects(() => engine.checkpoint("../etc", "manual"), /Invalid agent ID/);
    await engine.close({ budgetMs: 5_000 });
  });

  it("internal jobs resolve the workspace without an OpenClaw runtime (fix round 1)", async () => {
    const workspace = makeTempDir("ec-ws-");
    const host = createStubHost({ stateDir: makeTempDir("ec-state-"), workspaceDir: async () => workspace });
    const engine = createEngine(host, config(makeTempDir("ec-db-")), { internals: { embeddings: flatEmbedder() } });
    const gc = await engine.jobs.run("gc-run", "agent-a", { trigger: "harness" });
    assert.deepEqual([gc.outcome, gc.reason], ["skipped", "gc_disabled"]);
    for (const spec of engine.jobs.list()) {
      if (spec.name === "light-dream") continue;
      const run = await engine.jobs.run(spec.name, "agent-a", { trigger: "harness" });
      assert.ok(!(run.outcome === "failed" && run.reason === "error:TypeError"), `${spec.name} failed with a TypeError: ${run.error?.message}`);
    }
    await engine.close({ budgetMs: 5_000 });
  });

  it("recall() aborted while the host resolves the workspace comes back aborted (fix round 1)", async () => {
    const host = createStubHost({
      stateDir: makeTempDir("ec-state-"),
      workspaceDir: () => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    });
    const controller = new AbortController();
    const { signal } = controller;
    const engine = createEngine(host, config(makeTempDir("ec-db-")), { internals: { embeddings: flatEmbedder() } });
    const pending = engine.recall({ query: "what happened while I was away", principal, agent, signal });
    setTimeout(() => controller.abort(new Error("caller gave up")), 20);
    const result = await pending;
    assert.equal(result.degraded.reason, "aborted");
    await engine.close({ budgetMs: 5_000 });
  });

  it("one embedder serves the whole engine (fix round 1)", async () => {
    const embedder = flatEmbedder();
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ec-state-") }), config(makeTempDir("ec-db-")), { internals: { embeddings: embedder } });
    const internals = internalsOf(engine);
    assert.equal(internals.embeddings, embedder);
    assert.equal(internals.recallContext.embeddings, embedder);
    assert.equal(internals.captureContext.embeddings, embedder);
    assert.equal(internals.toolContext.embeddings, embedder);
    // Consumers built at construction time hold the same object: the
    // resource closer shuts down the injected embedder, not a real provider.
    let shutdowns = 0;
    embedder.shutdown = async () => { shutdowns += 1; };
    await engine.close({ budgetMs: 5_000 });
    assert.equal(shutdowns, 1);
  });

  it("recall() cache never crosses principals, an aborted recall stays degraded, and cached blocks are copies (final review C1)", async () => {
    // One embedder that answers until `mode.hang` flips, then only settles on abort.
    const mode = { hang: false };
    const flat = flatEmbedder();
    const probe = { calls: 0, abortedAt: null };
    const hanging = hangingEmbedder(probe);
    const switching = {
      embed: (...args) => (mode.hang ? hanging.embed(...args) : flat.embed(...args)),
      embedQuery: (...args) => (mode.hang ? hanging.embedQuery(...args) : flat.embedQuery(...args)),
      embedPassage: (...args) => (mode.hang ? hanging.embedPassage(...args) : flat.embedPassage(...args)),
      embedBatch: async (texts) => flat.embedBatch(texts),
      shutdown: async () => {},
    };
    const host = createStubHost({ stateDir: makeTempDir("ec-state-") });
    const engine = createEngine(host, config(makeTempDir("ec-db-")), { internals: { embeddings: switching } });
    const userA = { ...provedPrincipal, user: `user:v1:${"a".repeat(64)}` };
    const userB = { ...provedPrincipal, user: `user:v1:${"b".repeat(64)}` };
    const query = "what did we decide about the roadmap";
    const first = await engine.recall({ query, principal: userA, agent, signal: AbortSignal.timeout(8_000) });
    assert.equal(first.degraded, null);
    assert.ok(first.blocks.length > 0, "the first recall produced blocks to cache");

    mode.hang = true;
    const other = await engine.recall({ query, principal: userB, agent, signal: AbortSignal.timeout(150) });
    assert.deepEqual(other.degraded, { reason: "aborted", capability: "recall" }, "a timed-out recall is degraded, never served as a clean result");
    assert.deepEqual(other.blocks, [], "user B never receives user A's cached blocks");

    const again = await engine.recall({ query, principal: userA, agent, signal: AbortSignal.timeout(150) });
    assert.deepEqual(again.degraded, { reason: "aborted", capability: "recall" }, "a cached answer after an abort still says aborted");
    assert.deepEqual(again.blocks.map((b) => b.name), first.blocks.map((b) => b.name), "the same principal may reuse its own cache");
    for (let i = 0; i < again.blocks.length; i += 1) assert.notEqual(again.blocks[i], first.blocks[i], "cached blocks are copies");
    again.blocks[0].text = "mutated by the caller";
    const third = await engine.recall({ query, principal: userA, agent, signal: AbortSignal.timeout(150) });
    assert.notEqual(third.blocks[0].text, "mutated by the caller", "a caller's mutation never reaches the cache");
    await engine.close({ budgetMs: 5_000 });
  });

  it("recall() answered from the cache after the scheduler's own timeout says timeout, not clean (final re-review note 1)", async () => {
    const mode = { hang: false };
    const flat = flatEmbedder();
    const hanging = hangingEmbedder({ calls: 0, abortedAt: null });
    const pick = (name) => (...args) => (mode.hang ? hanging[name](...args) : flat[name](...args));
    const switching = { embed: pick("embed"), embedQuery: pick("embedQuery"), embedPassage: pick("embedPassage"), embedBatch: async (texts) => flat.embedBatch(texts), shutdown: async () => {} };
    const host = createStubHost({ stateDir: makeTempDir("ec-state-") });
    // 7.21.1: the keyword fallback would answer the hanging embedder before
    // the scheduler's timeout; this test pins the timeout-from-cache path.
    const baseCfg = config(makeTempDir("ec-db-"));
    const cfg = { ...baseCfg, runtime: { recallTimeoutMs: 400 }, recall: { ...(baseCfg.recall || {}), keywordFallback: { enabled: false } } };
    const engine = createEngine(host, cfg, { internals: { embeddings: switching } });
    const query = "which release notes are still open";
    // Precondition: one clean recall fills the cache. The first recall of a
    // fresh engine also pays the one-time cold cost (store open, table
    // creation): ~440 ms standalone on macOS against ~10-20 ms warm, and on a
    // loaded windows-2025 runner it overran the 400 ms budget (PR #219 run
    // 37432136368: this assertion saw degraded.timeout after 407 ms). Repeat
    // the same query until it is clean; only a timeout may precede that.
    let first = null;
    for (let attempt = 0; attempt < 5 && first?.degraded !== null; attempt += 1) {
      first = await engine.recall({ query, principal: provedPrincipal, agent, signal: AbortSignal.timeout(8_000) });
      if (first.degraded !== null) assert.deepEqual(first.degraded, { reason: "timeout", capability: "recall" }, "only the cold-start budget overrun is retried");
    }
    assert.equal(first.degraded, null);
    assert.ok(first.blocks.length > 0, "the first recall produced blocks to cache");
    mode.hang = true;
    const again = await engine.recall({ query, principal: provedPrincipal, agent, signal: AbortSignal.timeout(8_000) });
    assert.deepEqual(again.degraded, { reason: "timeout", capability: "recall" });
    assert.deepEqual(again.blocks.map((b) => b.name), first.blocks.map((b) => b.name), "the principal's own cached blocks are served");
    await engine.close({ budgetMs: 5_000 });
  });

  it("recall() reports an inner store failure as degraded error, not a clean result (final review I6)", async () => {
    const failing = flatEmbedder();
    failing.embedQuery = async () => { throw new Error("vector store unavailable"); };
    failing.embed = failing.embedQuery;
    const host = createStubHost({ stateDir: makeTempDir("ec-state-"), workspaceDir: async () => makeTempDir("ec-ws-") });
    // 7.21.1: with the keyword fallback (default) a failing embedder yields
    // the fallback, still reported as degraded; without it, an error.
    const baseCfg = config(makeTempDir("ec-db-"));
    const engine = createEngine(host, { ...baseCfg, recall: { ...(baseCfg.recall || {}), keywordFallback: { enabled: false } } }, { internals: { embeddings: failing } });
    const result = await engine.recall({ query: "what did we decide about the roadmap", principal, agent, signal: AbortSignal.timeout(8_000) });
    assert.equal(result.degraded?.reason, "error");
    assert.equal(result.degraded?.capability, "recall");
    await engine.close({ budgetMs: 5_000 });
    const withFallback = createEngine(createStubHost({ stateDir: makeTempDir("ec-state-"), workspaceDir: async () => makeTempDir("ec-ws-") }), config(makeTempDir("ec-db-")), { internals: { embeddings: failing } });
    const fallbackResult = await withFallback.recall({ query: "what did we decide about the roadmap", principal, agent, signal: AbortSignal.timeout(8_000) });
    assert.equal(fallbackResult.degraded?.reason, "embedding-unavailable");
    assert.equal(fallbackResult.degraded?.capability, "recall");
    await withFallback.close({ budgetMs: 5_000 });
  });

  it("an aborted recall does not mark due reminders presented (final review I7)", async () => {
    const { addPendingReminder, readPendingReminders } = await import("../lib/reminder-pending.js");
    const workspace = makeTempDir("ec-ws-");
    await addPendingReminder(workspace, workspace, "agent-a", { id: "r-1", text: "water the plants", remindAt: 1 });
    const controller = new AbortController();
    // The reaction-capability probe runs after the store search and right
    // before the reminder block: the caller gives up exactly there.
    const detectReactionsCapabilityCached = async () => { controller.abort(new Error("caller gave up")); return false; };
    const host = createStubHost({ stateDir: makeTempDir("ec-state-"), workspaceDir: async () => workspace });
    const engine = createEngine(host, config(makeTempDir("ec-db-")), { internals: { embeddings: flatEmbedder(), detectReactionsCapabilityCached } });
    const result = await engine.recall({ query: "what did we decide about the roadmap", principal, agent, signal: controller.signal });
    assert.equal(result.degraded?.reason, "aborted");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const pending = await readPendingReminders(workspace, workspace, "agent-a");
    assert.ok(pending.pending?.["r-1"], "the reminder is still pending after the aborted recall");
    await engine.close({ budgetMs: 5_000 });
  });

  it("recall() reads a proved user's dream echo with the Principal, not a user-less hook context (final review I3)", async () => {
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { resolveMemoryRequestContext } = await import("../lib/memory-request-context.js");
    const workspace = makeTempDir("ec-ws-");
    const user = `user:v1:${"c".repeat(64)}`;
    const workspaceIdentity = resolveMemoryRequestContext({ agentId: "agent-a", workspaceDir: workspace }).workspaceIdentity;
    writeFileSync(join(workspace, ".dream-echoes.jsonl"), `${JSON.stringify({
      sentence: "Last night the lighthouse keeper dreamt in teal.",
      createdAt: Date.now() - 60_000,
      aclBindings: { scope: "user", agentId: "agent-a", workspaceIdentity: "", ownerUserId: user },
    })}\n`);
    const host = createStubHost({ stateDir: makeTempDir("ec-state-"), workspaceDir: async () => workspace });
    const engine = createEngine(host, config(makeTempDir("ec-db-")), { internals: { embeddings: flatEmbedder() } });
    const result = await engine.recall({
      query: "what did we decide about the roadmap",
      principal: { ...provedPrincipal, workspace: workspaceIdentity, user },
      agent,
      signal: AbortSignal.timeout(8_000),
    });
    assert.equal(result.degraded, null);
    const memories = result.blocks.find((b) => b.name === "memories")?.text ?? "";
    assert.match(memories, /lighthouse keeper dreamt in teal/, "the user-scoped echo reaches its proved owner");
    await engine.close({ budgetMs: 5_000 });
  });

  it("capture() on a routing-less host stores a host-classified turn and reports the count (final review I2, m5)", async () => {
    const workspace = makeTempDir("ec-ws-");
    const host = createStubHost({ stateDir: makeTempDir("ec-state-"), workspaceDir: async () => workspace });
    const engine = createEngine(host, { ...config(makeTempDir("ec-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const messages = [
      { role: "user", content: "Please remember that I always prefer green tea over coffee in the morning." },
      { role: "assistant", content: "Noted: green tea in the morning." },
      { role: "user", content: "Also remember that my sister Mira lives in Lisbon and visits every spring." },
    ];
    const outcome = await engine.capture({ agentId: "agent-a", principal, agent, messages, sessionKey: "agent:agent-a:main", incognito: false, signal: AbortSignal.timeout(8_000) }).done;
    assert.equal(outcome.reason, undefined, `not skipped: ${outcome.reason}`);
    assert.ok(outcome.stored >= 2, `stored reports the actual count (${outcome.stored})`);
    await engine.close({ budgetMs: 5_000 });
  });

  it("jobs.run passes only signal and trigger; dryRun is refused without running (final review I5)", async () => {
    const workspace = makeTempDir("ec-ws-");
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ec-state-"), workspaceDir: async () => workspace }), config(makeTempDir("ec-db-")));
    const injected = await engine.jobs.run("gc-run", "agent-a", { preSkip: { reason: "host-injected" }, input: { forged: true } });
    assert.deepEqual([injected.outcome, injected.reason], ["skipped", "gc_disabled"], "a host cannot inject preSkip/input");
    const dry = await engine.jobs.run("gc-run", "agent-a", { dryRun: true });
    assert.deepEqual([dry.outcome, dry.reason, dry.job, dry.trigger], ["skipped", "dry_run_unsupported", "gc-run", "harness"]);
    const history = await engine.jobs.history("agent-a", { job: "gc-run" });
    assert.ok(!history.some((row) => row.runId === dry.runId), "a dry run writes no ledger row");
    const aborted = await engine.jobs.run("gc-run", "agent-a", { signal: AbortSignal.abort() });
    assert.deepEqual([aborted.outcome, aborted.reason], ["skipped", "aborted"], "an already-aborted signal is observed before start");
    await engine.close({ budgetMs: 5_000 });
  });

  it("close() never rejects, and recall/capture/jobs.run after close say the engine is closed (final review m4)", async () => {
    const warned = [];
    const host = createStubHost({ stateDir: makeTempDir("ec-state-"), logger: { info() {}, warn: (m) => warned.push(String(m)), error: (m) => warned.push(String(m)), debug() {} } });
    const engine = createEngine(host, config(makeTempDir("ec-db-")), { internals: { embeddings: flatEmbedder(), closeResources: async () => { throw new Error("store refused to close"); } } });
    await engine.close({ budgetMs: 5_000 });
    assert.ok(warned.some((m) => /close failed/.test(m)), "the close failure is logged");
    assert.ok(warned.every((m) => !/store refused to close/.test(m)), "the close error text is redacted");
    const recalled = await engine.recall({ query: "anything at all", principal, agent, signal: AbortSignal.timeout(1_000) });
    assert.equal(recalled.degraded?.reason, "engine-closed");
    const captured = await engine.capture({ agentId: "agent-a", principal, agent, messages: [], incognito: false, signal: AbortSignal.timeout(1_000) }).done;
    assert.deepEqual(captured, { stored: 0, skipped: 1, reason: "engine-closed" });
    await assert.rejects(() => engine.jobs.run("gc-run", "agent-a"), /engine closed/);
  });

  it("capture() returns a handle immediately", async () => {
    let releaseDir;
    let dirSettled = false;
    const dirGate = new Promise((resolve) => { releaseDir = resolve; });
    const wsDir = makeTempDir("ec-ws-");
    const engine = createEngine(
      createStubHost({
        stateDir: makeTempDir("ec-state-"),
        workspaceDir: async () => { await dirGate; dirSettled = true; return wsDir; },
      }),
      config(makeTempDir("ec-db-")),
    );
    const handle = engine.capture({ agentId: "agent-a", principal, agent, messages: [{ role: "user", content: "hi" }], incognito: false, signal: AbortSignal.timeout(5_000) });
    assert.equal(typeof handle?.then, "undefined", "capture() returns a synchronous handle");
    assert.equal(dirSettled, false, "capture() returns before async work settles");
    assert.equal(typeof handle.id, "string");
    assert.ok(handle.done instanceof Promise);
    const settledBeforeAbort = await Promise.race([
      handle.done.then(() => true),
      new Promise((resolve) => setImmediate(() => resolve(false))),
    ]);
    assert.equal(settledBeforeAbort, false, "handle.done remains pending while capture work is blocked");
    handle.abort("test over");
    releaseDir();
    const outcome = await handle.done;
    assert.equal(outcome.stored, 0);
    const incognito = await engine.capture({ agentId: "agent-a", principal, agent, messages: [], incognito: true, signal: AbortSignal.timeout(5_000) }).done;
    assert.deepEqual(incognito, { stored: 0, skipped: 1, reason: "incognito" });
    const unclassified = await engine.capture({ agentId: "agent-a", principal, agent, messages: [], signal: AbortSignal.timeout(5_000) }).done;
    assert.equal(unclassified.reason, "incognito", "an unclassified turn fails closed");
    const mismatch = await engine.capture({ agentId: "agent-b", principal, agent, messages: [], incognito: false, signal: AbortSignal.timeout(5_000) }).done;
    assert.equal(mismatch.reason, "principal-agent-mismatch");
    await engine.close({ budgetMs: 5_000 });
  });

  it("runCommand on a host without a command surface degrades instead of throwing", async () => {
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ec-state-") }), config(makeTempDir("ec-db-")));
    assert.deepEqual(engine.commands.map((c) => c.name), ["plur1bus"]);
    const result = await engine.runCommand("plur1bus", "status", provedPrincipal, agent);
    assert.equal(result.details.reason, "commands-unavailable");
    assert.equal(typeof result.text, "string");
    const unknown = await engine.runCommand("nope", "", provedPrincipal, agent);
    assert.equal(unknown.details.reason, "unknown-command");
    await engine.close({ budgetMs: 5_000 });
  });

  it("open(), channels and the embedding and admin surfaces are present", async () => {
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ec-state-"), workspaceDir: async () => makeTempDir("ec-ws-") }), config(makeTempDir("ec-db-")), { internals: { embeddings: flatEmbedder() } });
    const store = await engine.open("agent-a");
    assert.equal(store.agentId, "agent-a");
    assert.equal((await engine.status()).agents, 1);
    await store.close();
    assert.equal((await engine.status()).agents, 0);
    assert.equal(engine.channels.has("telegram"), true);
    assert.ok(engine.channels.list().includes("telegram"));
    const [vector] = await engine.embedding.embed(["hello"], { kind: "query", identity: null, signal: AbortSignal.timeout(1_000) });
    assert.equal(vector.length, 384);
    const userAgent = { origin: "user", background: false };
    // No `workspace` claim: the canonical workspace identity comes from the
    // stub host's real workspaceDir, same as tests/e1-memory-ops-write.test.js's
    // principalForDestructive (a claimed "workspace:v1:main" would conflict with it).
    const { workspace: _workspace, ...principalNoWorkspaceClaim } = provedPrincipal;
    await assert.rejects(() => engine.admin.forget(randomUUID(), principalNoWorkspaceClaim, userAgent), (e) => e.code === "not-found");
    assert.equal(typeof engine.admin.share, "function");
    await engine.close({ budgetMs: 5_000 });
  });

  it("close() under a tiny budget still resolves, and stays idempotent", async () => {
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ec-state-") }), config(makeTempDir("ec-db-")));
    const started = Date.now();
    await engine.close({ budgetMs: 1 });
    assert.ok(Date.now() - started < 1_000);
    assert.equal(engine.close({ budgetMs: 1 }), engine.close());
  });

  it("no engine module imports openclaw", () => {
    const { engine } = readRuntimeSources();
    for (const [name, source] of Object.entries(engine)) {
      assert.ok(!/\bfrom\s+["']openclaw|import\(\s*["']openclaw/.test(source), `engine module ${name} imports openclaw`);
    }
  });

  it("re-embedding target reads use the engine's pool class (halfLifeOverrides reach them)", () => {
    const { engine } = readRuntimeSources();
    assert.ok(!/new AgentDbPool\(/.test(engine.createEngine), "createEngine constructs a bare AgentDbPool");
    assert.ok(/const targetPool = new EngineAgentDbPool\(/.test(engine.createEngine), "withTargetGenerationDb uses EngineAgentDbPool");
  });

  it("contract 1.13.0 exposes a typed MemoryOps surface", async () => {
    const engine = createEngine(createStubHost(), {});
    assert.equal(engine.contract, "1.19.0");
    assert.equal((await engine.status()).contract, "1.19.0");
    for (const m of ["list", "show", "forget", "correct", "share", "state", "propose", "import", "rebind", "unbind", "unimport", "link"]) {
      assert.equal(typeof engine.memory[m], "function", `engine.memory.${m}`);
    }
    // 1.16.0: feature flags.
    assert.deepEqual({ ...engine.capabilities }, { memoryLink: true });
    assert.ok(Object.isFrozen(engine.capabilities));
    assert.equal(typeof engine.stores.adopt, "function", "engine.stores.adopt");
    assert.ok(Object.isFrozen(engine.stores));
    assert.equal(typeof engine.memory.proposals.list, "function", "engine.memory.proposals.list");
    assert.equal(typeof engine.memory.proposals.accept, "function", "engine.memory.proposals.accept");
    assert.equal(typeof engine.memory.proposals.reject, "function", "engine.memory.proposals.reject");
    assert.ok(Object.isFrozen(engine.memory));
    await engine.close();
  });
});

it("N48-2-3 N48-2-6 gc-run records an unreadable active writer as incomplete", async t => {
  const { mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const workspace = makeTempDir("gc-ws-");
  const host = createStubHost({ stateDir: makeTempDir("gc-state-"), workspaceDir: async () => workspace });
  const engine = createEngine(host, { ...config(makeTempDir("gc-db-")), gc: { enabled: true, minMemoryStrength: 0.5 } },
    { internals: { embeddings: flatEmbedder() } });
  t.after(() => engine.close({ budgetMs: 5000 }));
  const pool = internalsOf(engine).pool;
  const path = makeTempDir("gc-writer-");
  mkdirSync(join(path, "agent-b", "memories.lance"), { recursive: true });
  pool.authoritativeRouteDescriptor = () => ({ path, mode: "named", namespace: "active" });
  pool.withDb = async () => { throw new Error("unavailable"); };
  const run = await engine.jobs.run("gc-run", "agent-a", { trigger: "harness" });
  assert.equal(run.outcome, "incomplete");
  const [last] = await engine.jobs.history("agent-a", { job: "gc-run" });
  assert.equal(last.outcome, "incomplete");
  assert.equal(last.reason, "gc_failed");
});
