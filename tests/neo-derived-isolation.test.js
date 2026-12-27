import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createNeoStore, isDerivedRecordAccessible, stampDerivedVisibility } from "../lib/neo-arch.js";
import { findBestPattern, formatPatternBlock } from "../lib/pattern-surface.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const alice = { agentId: "alice", workspaceIdentity: "workspace:v1:team", userPrincipal: "user-a",
  workspaceAliases: { paths: [], aliases: [] } };
const bob = { ...alice, agentId: "bob", userPrincipal: "user-b" };

for (const kind of ["Patterns", "Dreams", "Episodes", "GraphEdges"]) {
  test(`Neo ${kind} denies unbound reads, including a cached tail, and respects private ownership`, () => {
    const store = createNeoStore(makeTempDir("neo-derived-"), "team");
    store[`append${kind}`]([{ id: "a", agentId: "alice", workspaceKey: "team" }]);
    const read = store[`read${kind}`];
    assert.deepEqual(read(10, alice).map(x => x.id), ["a"]);
    for (const caller of [undefined, null, {}, { agentId: " " }, bob, { requesterAgentId: "bob" }]) {
      assert.deepEqual(read(10, caller), []);
    }
    assert.deepEqual(read(10, { requesterAgentId: "alice" }).map(x => x.id), ["a"]);
  });
}

test("derived workspace and user visibility require the corresponding trusted principal", () => {
  const workspace = stampDerivedVisibility({ id: "w" }, { agentId: "alice", scope: "workspace", workspaceIdentity: alice.workspaceIdentity });
  const user = stampDerivedVisibility({ id: "u" }, { agentId: "alice", scope: "user", ownerUserId: alice.userPrincipal });
  assert.equal(isDerivedRecordAccessible(workspace, bob), true);
  assert.equal(isDerivedRecordAccessible(workspace, { ...alice, workspaceIdentity: "elsewhere" }), false);
  assert.equal(isDerivedRecordAccessible(user, alice), true);
  assert.equal(isDerivedRecordAccessible(user, { ...alice, userPrincipal: "user-b" }), false);
  assert.equal(isDerivedRecordAccessible(user, { requesterAgentId: "alice", requesterOwnerId: "user-a" }), true);
  for (const item of [workspace, user, { agentId: "alice" }]) {
    for (const caller of [undefined, null, {}, { requesterWorkspaceKey: alice.workspaceIdentity, requesterOwnerId: "user-a" }]) {
      assert.equal(isDerivedRecordAccessible(item, caller), false);
    }
  }
  assert.equal(isDerivedRecordAccessible({ agentId: "bob", visibility: { scope: "agent_private", agentId: "alice" } }, alice), false);
  assert.equal(isDerivedRecordAccessible({ agentId: "alice", visibility: { scope: "unknown" } }, alice), false);
});

test("a visibility stamp cannot override conflicting REM ownership", () => {
  for (const [scope, field, value] of [
    ["agent-private", "agentId", "bob"],
    ["workspace", "workspaceIdentity", "workspace:v1:other"],
    ["user", "ownerUserId", "user-b"],
  ]) {
    const binding = { scope, agentId: "alice",
      workspaceIdentity: scope === "workspace" ? alice.workspaceIdentity : "",
      ownerUserId: scope === "user" ? alice.userPrincipal : "" };
    const record = stampDerivedVisibility({ aclBindings: binding }, binding);
    assert.equal(isDerivedRecordAccessible(record, alice), true);
    assert.equal(isDerivedRecordAccessible({ ...record, aclBindings: { ...binding, [field]: value } }, alice), false, field);
  }
});

test("shared memory ids cannot trigger a different agent's pattern in the prompt", async () => {
  const store = createNeoStore(makeTempDir("neo-pattern-"), "team");
  const recentMemoryIds = ["one", "two"];
  store.appendPatterns([{ id: "private", memberIds: recentMemoryIds, confidence: 1, description: "private marker" }], { agentId: "alice" });
  const render = async caller => {
    const hit = await findBestPattern({ recentMemoryIds, patternRecords: store.readPatterns(100, caller) });
    return hit ? formatPatternBlock(hit.pattern, hit.triggerIds, hit.score) : "";
  };
  assert.match(await render(alice), /private marker/);
  assert.equal(await render(bob), "");
  assert.equal(await render(), "");
});

test("a graph edge requires authorization at both ends, even after a cache hit", () => {
  const store = createNeoStore(makeTempDir("neo-graph-"), "team");
  const source = { schemaVersion: 1, agentId: "alice", scope: "agent-private", workspaceIdentity: "", ownerUserId: "" };
  const target = { ...source, scope: "workspace", workspaceIdentity: alice.workspaceIdentity };
  const edge = { source: "p", target: "w", ownershipStatus: "bound", sourceOwnership: source, targetOwnership: target, ownership: { source, target } };
  store.appendGraphEdges([edge]);
  assert.equal(store.readGraphEdges(10, alice).length, 1);
  assert.equal(store.readGraphEdges(10, bob).length, 0);
  assert.equal(store.readGraphEdges(10, { ...alice, workspaceIdentity: "workspace:v1:other" }).length, 0);
  assert.equal(store.readGraphEdges(10).length, 0);
});

test("agent_end state cannot carry open episode text or watermarks across agents", () => {
  const root = makeTempDir("neo-hooks-");
  const agentStore = hookAgentId => createNeoStore(root, "team", { hookAgentId });
  agentStore("alice").recordHook("agent_end", { openEpisode: { turns: [{ content: "private" }] }, lastProcessedMessageCount: 7 });
  assert.deepEqual(agentStore("bob").readHooks(), {});
  assert.equal(agentStore("alice").readHooks().agent_end.lastProcessedMessageCount, 7);
});

test("graph pruning and unimport preserve other agents, concurrent appends and revisions", () => {
  const store = createNeoStore(makeTempDir("neo-prune-"), "team");
  const edge = { id: "a1", source: "reused", target: "old", strength: 0.1 };
  store.appendGraphEdges([edge], alice);
  store.appendGraphEdges([{ ...edge, id: "b1" }], bob);
  const selected = store.readGraphEdges(10, alice);
  store.appendGraphEdges([{ ...edge, id: "a2", strength: 1 }], alice);
  assert.equal(store.removeGraphEdges(selected, bob).removed, 0);
  assert.equal(store.removeGraphEdges(selected, alice).removed, 1);
  assert.deepEqual(store.readGraphEdges(10, alice).map(item => item.id), ["a2"]);
  assert.equal(store.removeGraphEdgesTouching(["reused"], alice).removed, 1);
  assert.deepEqual(store.readGraphEdges(10, bob).map(item => item.id), ["b1"]);
});

test("only a proved owner DM reads REM partitions, even with weighting off and identical card ids", async t => {
  const { randomUUID } = await import("node:crypto");
  const { createEngine } = await import("../engine/create-engine.js");
  const { internalsOf } = await import("../engine/internals.js");
  const { createStubHost } = await import("../lib/host-services.js");
  const { buildRemPartitions } = await import("../lib/dreaming/rem-dream.js");
  const { config, flatEmbedder } = await import("./helpers/shared-workspace-engine.js");
  const workspaceDir = makeTempDir("acl-prompt-ws-");
  const embeddings = flatEmbedder();
  const engine = createEngine(createStubHost({
    stateDir: makeTempDir("acl-prompt-state-"), workspaceDir: async () => workspaceDir,
  }), {
    ...config(makeTempDir("acl-prompt-db-")),
    reranker: { enabled: false },
    neo: { enabled: true },
    continuityEngine: { enabled: true, patternSurfacing: { enabled: true } },
    recall: { contextWeighting: { enabled: false, owners: { alice: ["telegram:42"], bob: ["telegram:42"] } } },
  }, { internals: { embeddings } });
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const { pool, getNeoStore, recallContext } = internalsOf(engine);
  assert.ok(!recallContext.reranker, "REM visibility must not wait for a model download");
  const ids = [randomUUID(), randomUUID()];
  const text = ["The orchard uses drip irrigation on dry mornings.", "Orchard volunteers test pump pressure each Thursday."];
  for (const agentId of ["alice", "bob"]) {
    await pool.withWriteDb(agentId, async db => {
      for (const [i, id] of ids.entries()) {
        await db.store({ id, text: text[i], agentId, storedBy: agentId, scope: "agent-private",
          status: "active", category: "fact", vector: await embeddings.embed(text[i]), createdAt: Date.now() });
      }
    });
  }
  const [partition] = buildRemPartitions(alice);
  const pattern = { id: "synthesis", memberIds: ids, confidence: 1, description: "Alice private synthesis" };
  recallContext.createOwnerBoundNeoStore(partition).appendPatterns([pattern], partition);
  const hookStore = getNeoStore({ agentId: "bob", workspaceDir });
  hookStore.appendPatterns([{ ...pattern, id: "legacy", description: "Alice hook marker", confidence: 0.9 }], { agentId: "alice" });
  const { createPromptContextAssembler } = await import("../engine/recall/assemble-prompt-context.js");
  const { resolveMemoryRequestContext } = await import("../lib/memory-request-context.js");
  // Test visibility on complete recalls. A cold read under load can otherwise
  // race the scheduler deadline and return only the (empty) prelude.
  const assemble = createPromptContextAssembler({
    ...recallContext,
    runtimeScheduler: {
      ...recallContext.runtimeScheduler,
      runRecall: async ({ signal, phaseTimer }, work) => ({ ok: true, value: await work(signal, phaseTimer) }),
    },
  });
  const recall = async (agentId, kind = "direct", userId = "42") => {
    const chatId = kind === "direct" ? "42" : "-100";
    const sessionKey = `agent:${agentId}:telegram:default:${kind}:${chatId}`;
    const hook = { agentId, workspaceDir, sessionKey, channel: "telegram", accountId: "default",
      chatKind: kind === "direct" ? "private" : "group", chatId, userId };
    const promptText = "How do volunteers maintain the orchard irrigation system?";
    const result = await assemble({ prompt: promptText, messages: [{ role: "user", content: promptText }] }, hook, {
      memoryCtx: resolveMemoryRequestContext(hook), agentContext: { origin: "user", background: false },
      signal: new AbortController().signal,
    });
    const prompt = result.blocks.map(block => block.text).join("\n");
    for (const fact of text) assert.ok(prompt.includes(fact), prompt);
    return prompt;
  };
  assert.doesNotMatch(await recall("alice", "group"), /Alice|rem-pattern/);
  assert.doesNotMatch(await recall("alice", "direct", "7"), /Alice|rem-pattern/);
  assert.match(await recall("alice"), /Alice private synthesis/);
  assert.doesNotMatch(await recall("bob"), /Alice|rem-pattern/);
});

test("journal reads require a requester and private content dedupe stays within the agent", () => {
  const store = createNeoStore(makeTempDir("neo-journal-"), "shared");
  const first = { id: "one", agentId: "alice", statement: "Same evidence", visibility: { scope: "agent_private" } };
  const second = { ...first, agentId: "bob", id: "two" };
  for (const kind of ["Candidates", "Turns", "BehaviorCards"]) {
    store[`append${kind}`]([first, second]);
  }
  store.pruneAll();
  for (const kind of ["Candidates", "Turns", "BehaviorCards"]) {
    const read = store[`read${kind}`];
    assert.deepEqual(read(10), []);
    assert.deepEqual(read(10, null), []);
    assert.deepEqual(read(10, {}), []);
    assert.deepEqual(read(10, { requesterAgentId: "alice" }).map(item => item.id), ["one"]);
    assert.deepEqual(read(10, { requesterAgentId: "bob" }).map(item => item.id), ["two"]);
  }
});

test("first counter write migrates only matching text-free agent_end fields", async () => {
  const root = makeTempDir("neo-hooks-");
  const legacy = createNeoStore(root, "team");
  const fields = { lastProcessedMessageCount: 122, episodedTurnIds: ["t"], processedEpisodes: ["e"],
    processedDreams: ["d"], postProcessingFailures: 2 };
  legacy.recordHook("agent_end", { agentId: "alice", ...fields, openEpisode: { text: "private" }, sessionId: "secret" });
  const original = readFileSync(legacy.paths.hooks);
  const store = createNeoStore(root, "team", { hookAgentId: "alice" });
  await store.recordHookAsync("before_prompt_build");
  assert.deepEqual(store.readHooks(124).agent_end, fields);
  assert.deepEqual(readFileSync(legacy.paths.hooks), original);
});

test("main inherits shared dedupe sets but no counters when a subagent wrote last", async () => {
  const root = makeTempDir("neo-hooks-");
  const legacy = createNeoStore(root, "team");
  const shared = { episodedTurnIds: ["t"], processedEpisodes: ["e"], processedDreams: ["d"] };
  legacy.recordHook("agent_end", { agentId: "main", ...shared, lastProcessedMessageCount: 122,
    postProcessingFailures: 2, openEpisode: { text: "private" } });
  legacy.recordHook("agent_end", { agentId: "developer" });
  const main = createNeoStore(root, "team", { hookAgentId: "main" });
  await main.recordHookAsync("before_prompt_build");
  assert.deepEqual(main.readHooks().agent_end, shared);
  assert.deepEqual(main.readHooks(124).agent_end, { ...shared, lastProcessedMessageCount: 124 });
});

test("a fresh workspace starts at zero even after the first agent_end counter write", async () => {
  const root = makeTempDir("neo-hooks-");
  const store = createNeoStore(root, "team", { hookAgentId: "alice" });
  await store.recordHookAsync("agent_end", { agentId: "alice" });
  assert.equal(store.readHooks(4).agent_end.lastProcessedMessageCount, 0);
  assert.equal(createNeoStore(root, "team", { hookAgentId: "alice" }).readHooks(6).agent_end.lastProcessedMessageCount, 0);
});

for (const scenario of ["foreign", "malformed"]) {
  test("first agent_end starts at the current count when legacy state is " + scenario, async () => {
    const root = makeTempDir("neo-hooks-");
    const legacy = createNeoStore(root, "team");
    legacy.recordHook("agent_end", { agentId: "bob", lastProcessedMessageCount: 2, processedDreams: ["d"] });
    if (scenario === "malformed") writeFileSync(legacy.paths.hooks, "{");
    const store = createNeoStore(root, "team", { hookAgentId: "alice" });
    await store.recordHookAsync("agent_end", { agentId: "alice" });
    assert.equal(store.readHooks(38).agent_end.lastProcessedMessageCount, 38);
    assert.deepEqual(store.readHooks().agent_end.processedDreams, scenario === "foreign" ? ["d"] : undefined);
    assert.equal(createNeoStore(root, "team", { hookAgentId: "alice" }).readHooks(40).agent_end.lastProcessedMessageCount, 38);
  });
}

test("second start keeps the agent watermark even when legacy state changed", () => {
  const root = makeTempDir("neo-hooks-");
  const legacy = createNeoStore(root, "team");
  const open = () => createNeoStore(root, "team", { hookAgentId: "alice" });
  legacy.recordHook("agent_end", { agentId: "alice", lastProcessedMessageCount: 8 });
  assert.equal(open().readHooks(10).agent_end.lastProcessedMessageCount, 8);
  open().recordHook("agent_end", { lastProcessedMessageCount: 10 });
  legacy.recordHook("agent_end", { lastProcessedMessageCount: 25 });
  assert.equal(open().readHooks(12).agent_end.lastProcessedMessageCount, 10);
});
