// The proof of episoded turns is shared by all sessions of an agent and
// survives a compaction, an evicted session snapshot and a v7.29.3 rollback.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { createPostTurnWorkers, postTurnStore } from "../engine/capture/post-turn-work.js";
import { canonicalGraphOwnership } from "../lib/memory-graph.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { enqueuePostTurnWork } from "../lib/post-turn-queue.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "agent-a";
const workspaceKey = "team";
const logger = { warn() {}, info() {}, debug() {} };
const epoch = Date.UTC(2027, 0, 18);
const makeStore = (root = makeTempDir()) => createNeoStore(root, workspaceKey, { hookAgentId: agentId });
const turns = (tag, count) => Array.from({ length: count }, (_, i) => ({
  id: `${tag}-${i}`, role: i % 2 ? "assistant" : "user", content: `Planning item ${i}`,
  createdAt: new Date(epoch + i * 1000).toISOString(), agentId, workspaceKey,
}));
const ids = list => list.map(turn => turn.id);

function runEpisodes(store, sessionKey, normalizedTurns, extra = {}) {
  const neoStore = extra.neoStore || postTurnStore(store, sessionKey);
  return createPostTurnWorkers({ logger: extra.logger || logger, mergingEnabled: false }).runEpisodePostTurn({
    agentId, ctx: { workspaceKey }, sessionKey, neoStore, normalizedTurns,
    digestHash: ids(normalizedTurns).join(), episodeSources: extra.episodeSources, signal: extra.signal,
  });
}
const episodes = store => new Map(store.readEpisodes(1000, { requesterAgentId: agentId, requesterWorkspaceKey: workspaceKey }).map(ep => [ep.id, ep]));
function assertEachTurnOnce(store, expected) {
  const all = [...episodes(store).values()].flatMap(ep => ep.memoryIds);
  assert.deepEqual([...all].sort(), [...expected].sort());
}

test("a session evicted by 32 others still knows its episoded turns", async () => {
  const store = makeStore();
  const old = turns("main", 4);
  assert.equal(await runEpisodes(store, "main", old), true);
  for (let i = 0; i < 33; i += 1) postTurnStore(store, `other-${i}`).recordHook("agent_end", { lastProcessedMessageCount: 1 });
  const hooks = postTurnStore(store, "main").readHooks();
  assert.equal(hooks.agent_end, undefined, "the snapshot itself is gone");
  assert.ok(ids(old).every(id => hooks.knownEpisodedTurnIds.has(id)));
  const later = turns("main", 6);
  assert.equal(await runEpisodes(store, "main", later), true);
  assertEachTurnOnce(store, ids(later));
});

test("a second queue entry with turns of the first one episodes only the new turns", async () => {
  const store = makeStore();
  assert.equal(await runEpisodes(store, "main", turns("main", 4)), true);
  // Without an open episode to continue, old and new turns would share a new one.
  postTurnStore(store, "main").recordHook("agent_end", { openEpisode: null });
  const later = turns("main", 6);
  assert.equal(await runEpisodes(store, "main", later), true);
  assertEachTurnOnce(store, ids(later));
});

test("the queue does not dream again about turns an earlier entry finished", async () => {
  const root = makeTempDir();
  const store = makeStore(root);
  const run = async (sessionKey, list, episodesToo = true) => {
    const prompts = [];
    enqueuePostTurnWork(root, agentId, { neoWorkspaceKey: workspaceKey, ctx: { workspaceKey }, sessionKey, digestHash: ids(list).join(), turns: list, lightDream: true, episodes: episodesToo });
    const body = createInternalJobBodies({
      host: { logger }, neoEnabled: true, neoRoot: root, baseDbPath: root, cfg: {}, dreamNarrativeCfg: { enabled: false },
      resolveTemperamentName: () => "", conversationInsightsLlmCfg: { model: "test", apiKey: "test" }, mergingEnabled: false,
      callLlm: async messages => { prompts.push(JSON.stringify(messages)); return "[]"; },
      pool: { withDb: (_agent, fn) => fn({ table: {} }) }, formatJsonCommandResult: value => value,
    });
    const result = await body("post-turn-refine", { input: { commandCtx: { agentId } }, skip: (_reason, reply) => reply });
    assert.deepEqual([result.processed, result.remaining], [1, 0]);
    return prompts.join("\n");
  };
  assert.equal(await runEpisodes(store, "main", turns("main", 6)), true);
  assert.equal(await run("main", turns("main", 8)), "", "two new turns are too few for a dream");
  assertEachTurnOnce(store, ids(turns("main", 8)));
  assert.match(await run("main", turns("main", 8), false), /Planning item 0/,
    "an entry without episodes says nothing about the dream");
});

test("the v7.29.3 list stays valid for good and v7.29.3 finds the new turns in it", () => {
  const store = makeStore();
  const legacy = Array.from({ length: 2000 }, (_, i) => `legacy-${i}`);
  store.recordHook("agent_end", { episodedTurnIds: legacy, lastProcessedMessageCount: 9 });
  const chat = postTurnStore(store, "main");
  for (let i = 0; i < 25; i += 1) {
    chat.recordHook("agent_end", { episodedTurnIds: Array.from({ length: (i + 1) * 100 }, (_, n) => `new-${n}`).slice(-2000), lastProcessedMessageCount: i });
  }
  const known = postTurnStore(store, "main").readHooks().knownEpisodedTurnIds;
  assert.ok(legacy.every(id => known.has(id)));
  const shared = store.readHooks().agent_end;
  assert.equal(shared.episodedTurnIds.length, 2000);
  assert.equal(shared.episodedTurnIds.at(-1), "new-2499");
  assert.equal(shared.lastProcessedMessageCount, 9);
});

test("a long session does not push the other sessions out of the shared list", () => {
  const store = makeStore();
  const long = postTurnStore(store, "long");
  const own = Array.from({ length: 1900 }, (_, i) => `long-${i}`);
  long.recordHook("agent_end", { episodedTurnIds: own });
  for (let i = 0; i < 100; i += 1) postTurnStore(store, `s-${i}`).recordHook("agent_end", { episodedTurnIds: [`s-${i}`] });
  for (let i = 0; i < 90; i += 1) long.recordHook("agent_end", { episodedTurnIds: [...own, `long-new-${i}`] });
  const known = postTurnStore(store, "s-0").readHooks().knownEpisodedTurnIds;
  assert.ok(Array.from({ length: 100 }, (_, i) => `s-${i}`).every(id => known.has(id)));
});

test("the hook file stops growing", () => {
  const store = makeStore();
  const fill = round => {
    for (let s = 0; s < 40; s += 1) {
      postTurnStore(store, `chat-${s}`).recordHook("agent_end", { episodedTurnIds: Array.from({ length: 2000 }, (_, i) => `t-${round}-${100 + s}-${10000 + i}`) });
    }
    return statSync(store.paths.hooks).size;
  };
  const first = fill(1);
  assert.equal(fill(2), first);
  assert.equal(fill(3), first);
});

for (const failure of ["graph write", "abort after the append"]) {
  test(`episodes are not written twice after a failure: ${failure}`, async () => {
    const store = makeStore();
    const warnings = [];
    const base = postTurnStore(store, "main");
    const controller = new AbortController();
    const neoStore = failure === "graph write"
      ? { ...base, appendGraphEdges() { throw new Error("graph locked"); } }
      : { ...base, appendEpisodesAsync: async list => { await base.appendEpisodesAsync(list); controller.abort(); } };
    const list = turns("main", 4);
    const episodeSources = [{ id: "row-1", turnId: "main-0", ownership: canonicalGraphOwnership({ agentId, scope: "agent-private" }) }];
    const extra = { neoStore, episodeSources, logger: { ...logger, warn: message => warnings.push(message) }, signal: controller.signal };
    assert.equal(await runEpisodes(store, "main", list, extra), true);
    assert.equal(await runEpisodes(store, "main", list), true);
    assert.equal(episodes(store).size, 1);
    assert.equal(warnings.length, failure === "graph write" ? 1 : 0);
    if (warnings.length) assert.match(warnings[0], /1 episode anchor edge\(s\) not written/);
  });
}

test("a damaged shared list costs nothing but itself", () => {
  const store = makeStore();
  store.recordHook("agent_end", {});
  const state = JSON.parse(readFileSync(store.paths.hooks, "utf8"));
  state.agent_end.episodedTurnIds = "broken";
  writeFileSync(store.paths.hooks, JSON.stringify(state));
  const chat = postTurnStore(store, "main");
  chat.recordHook("agent_end", { episodedTurnIds: ["t"] });
  assert.deepEqual([...chat.readHooks().knownEpisodedTurnIds], ["t"]);
});

test("episodes of one session never overlap, whoever starts them", async () => {
  const store = makeStore();
  const append = Promise.withResolvers();
  const slow = postTurnStore(store, "main");
  const first = runEpisodes(store, "main", turns("main", 4), {
    neoStore: { ...slow, appendEpisodesAsync: async (rows) => { await append.promise; return slow.appendEpisodesAsync(rows); } },
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = runEpisodes(store, "main", turns("main", 6));
  await new Promise(resolve => setTimeout(resolve, 20));
  append.resolve();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assertEachTurnOnce(store, ids(turns("main", 6)));
  assert.equal(episodes(store).size, 1);
});

test("the sessions used last stay, whatever the abandoned ones left open", () => {
  const store = makeStore();
  const session = name => postTurnStore(store, name);
  for (let i = 0; i < 40; i += 1) {
    session(`group-${i}`).recordHook("agent_end", { openDreamTurns: [{ id: "a", heldAt: Date.now() }] });
    // The chat has nothing open between two turns.
    if (i % 5 === 0) session("chat").recordHook("agent_end", { lastProcessedTurn: i + 1 });
  }
  assert.equal(session("chat").readHooks().agent_end?.lastProcessedTurn, 36);
  const state = JSON.parse(readFileSync(store.paths.hooks, "utf8"));
  assert.equal(Object.keys(state).filter(name => name.startsWith("post-turn:")).length, 32);
});

test("eviction spares sessions with open work and reports what is lost", () => {
  const store = makeStore();
  const warnings = [];
  const session = name => postTurnStore(store, name, { warn: line => warnings.push(line) });
  const waiting = (heldAt = Date.now()) => ({ openDreamTurns: [{ id: "a", heldAt }, { id: "b", heldAt }] });
  session("private-chat").recordHook("agent_end", waiting());
  session("expired").recordHook("agent_end", waiting(Date.now() - 8 * 86_400_000));
  session("growing").recordHook("agent_end", { openEpisode: { id: "e", endTime: new Date().toISOString(), turns: [{}] } });
  for (let i = 0; i < 40; i += 1) session(`idle-${i}`).recordHook("agent_end", { openEpisode: { id: "old", endTime: "2026-01-01T00:00:00Z", turns: [{}] } });
  const has = name => Boolean(session(name).readHooks().agent_end);
  assert.deepEqual(["private-chat", "growing", "expired", "idle-0"].map(has), [true, true, false, false]);
  assert.deepEqual(warnings, []);
  for (let i = 0; i < 31; i += 1) session(`busy-${i}`).recordHook("agent_end", waiting());
  assert.equal(has("private-chat"), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /sessions=1, waiting light dream turns=2, open episodes=0/);
  assert.doesNotMatch(warnings[0], /private-chat/);
});
