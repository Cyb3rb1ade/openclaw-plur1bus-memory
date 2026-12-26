// Nacharbeit nach dem Turn ueber den Cron post-turn-refine (7.18.14).
//
// Unter OpenClaw 2026.9.7 lehnt der Host Plugin-LLM-Aufrufe aus agent_end ab
// ("agent tool caller authority is no longer active", openclaw/openclaw#162941):
// Light-Traum-Erzaehlungen erreichten nie das Traumtagebuch, Episoden blieben
// ohne LLM. agent_end reiht die Arbeit jetzt ein, der Cron fuehrt sie aus.
import assert from "node:assert/strict";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, test } from "node:test";

import { createNeoStore, turnEventsFromMessages, workspaceKeyFromContext } from "../lib/neo-arch.js";
import { createEngine } from "../engine/create-engine.js";
import { createStubHost } from "../lib/host-services.js";
import {
  POST_TURN_MAX_ATTEMPTS,
  POST_TURN_RETRY_LATER,
  POST_TURN_QUEUE_CAP,
  POST_TURN_QUEUE_DIR,
  countPostTurnWork,
  drainPostTurnWork,
  enqueuePostTurnWork,
} from "../lib/post-turn-queue.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { selectEnabledFeatureCronSpecs } from "../lib/setup/feature-cron-plan.js";
import {
  POST_TURN_REFINE_UNSCHEDULED_REASON,
  postTurnStore,
  shouldDeferPostTurnLlm,
} from "../engine/capture/post-turn-work.js";
import { flatEmbedder } from "./helpers/shared-workspace-engine.js";
import { entryFiles, startPlugin } from "./helpers/post-turn-plugin.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "main";

describe("post-turn queue", () => {
  it("writes one private file per entry and drains FIFO", async () => {
    const base = makeTempDir("plur1bus-post-turn-");
    enqueuePostTurnWork(base, AGENT, { digestHash: "a" }, { now: 1000 });
    enqueuePostTurnWork(base, AGENT, { digestHash: "b" }, { now: 2000 });
    const files = entryFiles(base);
    assert.equal(files.length, 2);
    if (process.platform !== "win32") {
      assert.equal(statSync(join(base, POST_TURN_QUEUE_DIR, AGENT, files[0])).mode & 0o777, 0o600); // POSIX mode only
    }
    const seen = [];
    const result = await drainPostTurnWork(base, AGENT, async (entry) => { seen.push(entry.digestHash); return true; });
    assert.deepEqual(seen, ["a", "b"]);
    assert.deepEqual({ processed: result.processed, remaining: result.remaining }, { processed: 2, remaining: 0 });
    assert.equal(countPostTurnWork(base, AGENT), 0);
  });

  it("stops at a failed entry and keeps the order for the next run", async () => {
    const base = makeTempDir("plur1bus-post-turn-");
    for (const [now, digestHash] of [[1000, "a"], [2000, "b"], [3000, "c"]]) enqueuePostTurnWork(base, AGENT, { digestHash }, { now });
    const seen = [];
    const result = await drainPostTurnWork(base, AGENT, async (entry) => { seen.push(entry.digestHash); return entry.digestHash !== "b"; });
    assert.deepEqual(seen, ["a", "b"]);
    assert.deepEqual({ processed: result.processed, failed: result.failed, remaining: result.remaining }, { processed: 1, failed: 1, remaining: 2 });
    const head = JSON.parse(readFileSync(join(base, POST_TURN_QUEUE_DIR, AGENT, entryFiles(base)[0]), "utf8"));
    assert.deepEqual({ digestHash: head.digestHash, attempts: head.attempts }, { digestHash: "b", attempts: 1 });
  });

  it("goes on after an entry that later ones do not depend on, within the limit of one drain", async () => {
    const base = makeTempDir("plur1bus-post-turn-");
    for (const [now, digestHash] of [[1000, "a"], [2000, "b"], [3000, "c"], [4000, "d"]]) enqueuePostTurnWork(base, AGENT, { digestHash }, { now });
    const seen = [];
    const drain = (maxEntries) => drainPostTurnWork(base, AGENT, async (entry) => {
      seen.push(entry.digestHash);
      return entry.digestHash === "c" || POST_TURN_RETRY_LATER;
    }, { maxEntries });
    const result = await drain(3);
    assert.deepEqual(seen, ["a", "b", "c"]);
    assert.deepEqual({ processed: result.processed, failed: result.failed, remaining: result.remaining }, { processed: 1, failed: 2, remaining: 3 });
    await drain(10);
    const last = await drain(10);
    assert.equal(last.dropped, 2, "still at most three attempts");
    assert.equal(last.remaining, 1);
  });

  it("drops an entry after repeated failures so the queue moves on", async () => {
    const base = makeTempDir("plur1bus-post-turn-");
    enqueuePostTurnWork(base, AGENT, { digestHash: "bad" }, { now: 1000 });
    enqueuePostTurnWork(base, AGENT, { digestHash: "good" }, { now: 2000 });
    const warnings = [];
    const logger = { warn: (...args) => warnings.push(args.join(" ")) };
    for (let run = 1; run < POST_TURN_MAX_ATTEMPTS; run += 1) {
      await drainPostTurnWork(base, AGENT, async (entry) => entry.digestHash !== "bad", { logger });
    }
    const seen = [];
    const result = await drainPostTurnWork(base, AGENT, async (entry) => { seen.push(entry.digestHash); return entry.digestHash !== "bad"; }, { logger });
    assert.deepEqual(seen, ["bad", "good"]);
    assert.deepEqual({ dropped: result.dropped, processed: result.processed, remaining: result.remaining }, { dropped: 1, processed: 1, remaining: 0 });
    assert.match(warnings.join("\n"), /dropped after repeated failures/);
  });

  it("caps the queue, skips corrupt files and respects the drain lock", async () => {
    const base = makeTempDir("plur1bus-post-turn-");
    for (let i = 0; i < POST_TURN_QUEUE_CAP + 2; i += 1) enqueuePostTurnWork(base, AGENT, { n: i }, { now: 1000 + i, logger: { warn() {} } });
    assert.equal(countPostTurnWork(base, AGENT), POST_TURN_QUEUE_CAP);
    const dir = join(base, POST_TURN_QUEUE_DIR, AGENT);
    writeFileSync(join(dir, entryFiles(base)[0]), "{not json");
    writeFileSync(join(dir, ".drain.lock"), "{}");
    const locked = await drainPostTurnWork(base, AGENT, async () => true);
    assert.equal(locked.locked, true);
    rmSync(join(dir, ".drain.lock"));
    const result = await drainPostTurnWork(base, AGENT, async () => true, { maxEntries: 5, logger: { warn() {} } });
    assert.deepEqual({ dropped: result.dropped, processed: result.processed }, { dropped: 1, processed: 5 });
  });

  it("keeps agent queues apart and rejects path-like agent ids", () => {
    const base = makeTempDir("plur1bus-post-turn-");
    enqueuePostTurnWork(base, "bernhardine", { x: 1 });
    assert.equal(countPostTurnWork(base, "bernhardine"), 1);
    assert.equal(countPostTurnWork(base, AGENT), 0);
    assert.throws(() => enqueuePostTurnWork(base, "../escape", { x: 1 }));
  });
});

describe("shouldDeferPostTurnLlm", () => {
  it("runs inline unless defer is true and the host scheduled post-turn-refine", () => {
    const warnings = [];
    const host = { logger: { warn: (message) => warnings.push(String(message)) }, capabilities: {} };
    assert.equal(shouldDeferPostTurnLlm({}, host), false);
    assert.equal(shouldDeferPostTurnLlm({ runtime: {} }, host), false);
    assert.equal(shouldDeferPostTurnLlm({ runtime: { deferPostTurnLlm: false } }, host), false);
    assert.equal(shouldDeferPostTurnLlm({ runtime: { deferPostTurnLlm: true } }, host), false);
    assert.match(warnings.join("\n"), new RegExp(POST_TURN_REFINE_UNSCHEDULED_REASON));
    assert.equal(
      shouldDeferPostTurnLlm(
        { runtime: { deferPostTurnLlm: true } },
        { capabilities: { postTurnRefineScheduled: true } },
      ),
      true,
    );
  });

  it("createEngine materializes the OpenClaw default, then falls back inline without a drain", () => {
    const cfg = resolveEffectiveConfig({});
    assert.equal(cfg.runtime.deferPostTurnLlm, true);
    const warnings = [];
    assert.equal(
      shouldDeferPostTurnLlm(cfg, { logger: { warn: (message) => warnings.push(String(message)) }, capabilities: {} }),
      false,
    );
    assert.match(warnings.join("\n"), new RegExp(POST_TURN_REFINE_UNSCHEDULED_REASON));
  });

  it("createEngine without postTurnRefineScheduled runs a light dream or episode inline", async () => {
    const baseDbPath = join(makeTempDir("pt-inline-root-"), "lancedb-namespaced");
    const purposes = [];
    const warnings = [];
    const workspaceDir = makeTempDir("pt-inline-ws-");
    const host = createStubHost({
      stateDir: makeTempDir("pt-inline-state-"),
      workspaceDir: async () => workspaceDir,
      logger: { warn: (message) => warnings.push(String(message)) },
      runtime: {
        llm: {
          async complete(params) {
            const purpose = typeof params?.purpose === "string" ? params.purpose : "";
            if (purpose) purposes.push(purpose);
            return { text: "[]", provider: "test", model: "test", usage: {} };
          },
        },
      },
    });
    assert.notEqual(host.capabilities?.postTurnRefineScheduled, true);
    const engine = createEngine(host, {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: true,
      autoRecall: false,
      neo: { enabled: true },
      gc: { enabled: false },
      obsidianBridge: { enabled: false },
      merging: { enabled: true },
      dreaming: { enabled: false },
      skillMiner: { enabled: false },
      temporalContext: { enabled: false },
      conversationReactivationRecall: { enabled: false },
      reranker: { enabled: false },
      runtime: { recallTimeoutMs: 10_000, deferPostTurnLlm: true },
      duplicateThreshold: 1.01,
    }, { internals: { embeddings: flatEmbedder(), reranker: null } });
    try {
      const outcome = await engine.capture({
        agentId: "agent-a",
        principal: { agentId: "agent-a", workspace: "workspace:v1:main", channel: "telegram", accountId: "default", chat: { id: "c1", kind: "direct" }, trust: "inferred" },
        agent: { origin: "user", background: false },
        messages: [
          { role: "user", content: "We decided to move the weekly planning meeting to Thursday mornings from now on." },
          { role: "assistant", content: "Noted: weekly planning moves to Thursday mornings." },
          { role: "user", content: "Also remember that the release freeze starts two days before every planning meeting." },
          { role: "assistant", content: "Understood, the release freeze begins two days earlier." },
        ],
        sessionKey: "agent:agent-a:main",
        incognito: false,
        signal: AbortSignal.timeout(8_000),
      }).done;
      assert.ok(outcome.stored >= 1, JSON.stringify(outcome));
      for (let i = 0; i < 100 && !purposes.includes("conversation-insights") && !purposes.includes("episode-analysis"); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(entryFiles(baseDbPath, "agent-a").length, 0, "must not enqueue post-turn work");
      assert.match(warnings.join("\n"), new RegExp(POST_TURN_REFINE_UNSCHEDULED_REASON));
      assert.ok(
        purposes.includes("conversation-insights") || purposes.includes("episode-analysis"),
        `inline light dream or episode must call the LLM, got: ${purposes.join(",") || "(none)"}`,
      );
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });
});

describe("post-turn-refine feature cron selection", () => {
  const config = (pluginConfig) => ({ plugins: { entries: { "memory-lancedb-namespaced": { config: pluginConfig } } } });
  const features = (pluginConfig) => selectEnabledFeatureCronSpecs(config(pluginConfig)).map((spec) => spec.feature);

  it("is provisioned by default and follows runtime.deferPostTurnLlm and neo", () => {
    assert.ok(features({}).includes("post-turn-refine"));
    assert.ok(!features({ runtime: { deferPostTurnLlm: false } }).includes("post-turn-refine"));
    assert.ok(!features({ neo: { enabled: false } }).includes("post-turn-refine"));
  });
});

async function runTurn(t, runtimeOverrides, foreignSession = false) {
  const { api, baseDbPath, agentId, purposes } = await startPlugin(t, runtimeOverrides);

  const sessionKey = `agent:${agentId}:main`;
  const context = {
    agentId,
    workspaceDir: baseDbPath,
    sessionKey,
    sessionId: "session-post-turn",
    messageProvider: "telegram",
    senderId: "owner",
    chatId: "private-chat",
  };
  const legacy = createNeoStore(join(baseDbPath, "_neo"), workspaceKeyFromContext(context));
  const history = [
    { role: "user", content: "Remember that the team uses the north office every Monday." },
    { role: "assistant", content: "I will remember the location." },
  ];
  const legacyTurns = turnEventsFromMessages(history, {
    agentId, workspaceKey: workspaceKeyFromContext(context), sessionKey: foreignSession ? sessionKey + ":other" : sessionKey,
  });
  legacy.recordHook("agent_end", {
    agentId: "developer", lastProcessedMessageCount: history.length, episodedTurnIds: legacyTurns.map(t => t.id),
  });
  const first = { success: true, runId: "run-existing-history", sessionKey, sessionId: context.sessionId, messages: history };
  await api._emit("agent_end", first, context);
  if (foreignSession) {
    await api._emit("agent_end", { ...first, runId: "repeat" }, context);
    const files = entryFiles(baseDbPath, agentId);
    assert.equal(files.length, 1, "process an unproven session exactly once");
    const entry = JSON.parse(readFileSync(join(baseDbPath, POST_TURN_QUEUE_DIR, agentId, files[0]), "utf8"));
    assert.deepEqual(entry.turns.map(t => t.content), history.map(msg => msg.content));
    return;
  }
  assert.equal(entryFiles(baseDbPath, agentId).length, 0, "matching legacy turn IDs must not replay old history");
  const messages = [
    ...history,
    { role: "user", content: "We decided to move the weekly planning meeting to Thursday mornings from now on." },
    { role: "assistant", content: "Noted: weekly planning moves to Thursday mornings." },
    { role: "user", content: "Also remember that the release freeze starts two days before every planning meeting." },
    { role: "assistant", content: "Understood, the release freeze begins two days earlier." },
  ];
  const emitTurn = (runId, list) => api._emit("agent_end", { success: true, runId, sessionKey, sessionId: context.sessionId, messages: list }, context);
  await emitTurn("run-post-turn", messages);

  return { api, baseDbPath, agentId, purposes, messages, emitTurn, store: createNeoStore(join(baseDbPath, "_neo"), workspaceKeyFromContext(context), { hookAgentId: agentId }), sessionKey };
}

test("an upgrade preserves an equally long session despite identical text and a foreign watermark", async (t) => {
  await runTurn(t, {}, true);
});

test("OpenClaw adapter queues light dream and episodes; the cron runs their LLM calls", async (t) => {
  const { api, baseDbPath, agentId, purposes, messages, emitTurn } = await runTurn(t, {});
  const queued = entryFiles(baseDbPath, agentId);
  assert.equal(queued.length, 1, JSON.stringify(api._logs.filter(([level]) => level !== "debug")).slice(0, 2000));
  const entry = JSON.parse(readFileSync(join(baseDbPath, POST_TURN_QUEUE_DIR, agentId, queued[0]), "utf8"));
  assert.deepEqual({ light: entry.lightDream, episodes: entry.episodes, turns: entry.turns.length }, { light: true, episodes: true, turns: 4 });
  assert.equal(entry.ctx.workspaceDir, baseDbPath);
  for (const purpose of ["conversation-insights", "dream-narrative", "episode-analysis"]) {
    assert.ok(!purposes.includes(purpose), `${purpose} must not run inside agent_end`);
  }

  const command = api._commands.find((candidate) => candidate.name === "plur1bus");
  const reply = await command.handler({
    args: "internal post-turn-refine",
    agentId,
    channel: "cron",
    origin: "cron",
    source: "cron",
    sessionKey: `agent:${agentId}:cron:plur1bus-post-turn-refine`,
    config: {},
    workspaceDir: baseDbPath,
  });
  const result = JSON.parse(reply.text);
  assert.deepEqual({ job: result.job, processed: result.processed, remaining: result.remaining }, { job: "post-turn-refine", processed: 1, remaining: 0 });
  assert.ok(purposes.includes("conversation-insights"), `cron ran the light dream insights: ${purposes.join(",")}`);
  assert.equal(entryFiles(baseDbPath, agentId).length, 0);
  for (const purpose of ["dream-narrative", "episode-analysis"]) {
    assert.ok(purposes.includes(purpose), `cron ran ${purpose}: ${purposes.join(",")}`);
  }

  // After a compaction the reset watermark hands over the whole shorter history:
  // here one turn v7.29.3 episoded and two of the job above, next to the new ones.
  const added = [
    { role: "user", content: "One more thing: the retrospective now takes place on Friday afternoon." },
    { role: "assistant", content: "Noted, retrospective on Friday afternoon." },
  ];
  await emitTurn("run-after-compaction", [messages[1], ...messages.slice(4), ...added]);
  const files = entryFiles(baseDbPath, agentId);
  assert.equal(files.length, 1);
  const next = JSON.parse(readFileSync(join(baseDbPath, POST_TURN_QUEUE_DIR, agentId, files[0]), "utf8"));
  assert.deepEqual(next.turns.map(turn => turn.content), added.map(message => message.content));
});

test("a repeated inline range still dreams about turns whose episodes succeeded", async (t) => {
  const { store, messages, emitTurn, sessionKey, purposes } = await runTurn(t, { deferPostTurnLlm: false });
  const hooks = () => postTurnStore(store, sessionKey).readHooks();
  for (let i = 0; i < 500 && !Number.isSafeInteger(hooks().agent_end?.lastProcessedTurn); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const { knownEpisodedTurnIds } = hooks();
  // The state after a run whose episodes were written and whose dream failed.
  postTurnStore(store, sessionKey).recordHook("agent_end", {
    lastProcessedTurn: 0, processedDreams: [], dreamedTurnIds: [], postProcessingFailures: 1, retryTurnIds: [...knownEpisodedTurnIds],
  });
  const before = purposes.filter(purpose => purpose === "conversation-insights").length;
  await emitTurn("run-retry", [...messages, { role: "user", content: "Thanks, that is all for the planning meeting." }]);
  for (let i = 0; i < 500 && hooks().agent_end.postProcessingFailures !== 0; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(purposes.filter(purpose => purpose === "conversation-insights").length > before);
  assert.deepEqual(hooks().agent_end.retryTurnIds, []);
});

test("runtime.deferPostTurnLlm=false keeps the inline agent_end path", async (t) => {
  const { baseDbPath, agentId, purposes } = await runTurn(t, { deferPostTurnLlm: false });
  for (let i = 0; i < 50 && !purposes.includes("conversation-insights"); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(entryFiles(baseDbPath, agentId).length, 0);
  assert.ok(purposes.includes("conversation-insights"), `inline light dream ran: ${purposes.join(",")}`);
});

const contents = turns => turns.map(turn => turn.content);
const dated = (role, content, at) => ({ role, content, timestamp: at });
async function waitFor(check) {
  for (let i = 0; i < 1000 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check());
}

test("a repeated short answer after a compaction is a new turn in queue and journal", async (t) => {
  const { api, baseDbPath, agentId, emitTurn, store } = await runTurn(t, {});
  const queued = () => {
    const file = entryFiles(baseDbPath, agentId).at(-1);
    return JSON.parse(readFileSync(join(baseDbPath, POST_TURN_QUEUE_DIR, agentId, file), "utf8")).turns;
  };
  const journaled = () => readFileSync(store.paths.turns, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const answers = () => journaled().filter(turn => turn.content === "Yes, please do that.");
  const start = Date.now() + 60_000;
  const before = [
    dated("user", "Should the nightly backup of the database run every day?", start),
    dated("assistant", "I can switch the nightly backup to daily. Shall I?", start + 1000),
    dated("user", "Yes, please do that.", start + 60_000),
    dated("assistant", "The nightly backup now runs every day.", start + 61_000),
  ];
  await emitTurn("run-before", [...Array.from({ length: 6 }, (_, i) => dated("user", `Earlier note number ${i} about the project.`, start - 1000)), ...before]);
  await api._commands.find(command => command.name === "plur1bus").handler({
    args: "internal post-turn-refine", agentId, channel: "cron", origin: "cron", source: "cron",
    sessionKey: `agent:${agentId}:cron:plur1bus-post-turn-refine`, config: {}, workspaceDir: baseDbPath,
  });
  assert.equal(entryFiles(baseDbPath, agentId).length, 0);
  assert.equal(answers().length, 1);

  // The compaction drops the first answer and keeps one message; the host rewrites times by up to a second.
  const kept = before.slice(3).map(message => ({ ...message, timestamp: message.timestamp + 700 }));
  const later = start + 3_600_000;
  const added = [
    dated("user", "Please delete the old contract draft.", later),
    dated("assistant", "I would delete the old contract draft for good. Confirm?", later + 1000),
    dated("user", "Yes, please do that.", later + 60_000),
    dated("assistant", "The old contract draft is gone.", later + 61_000),
  ];
  await emitTurn("run-compacted", [...kept, ...added]);
  assert.deepEqual(contents(queued()), contents(added), "old turns stay out, the new answer stays in");
  assert.equal(answers().length, 2);
  const journal = new Set(journaled().map(turn => turn.id));
  assert.ok(queued().every(turn => journal.has(turn.id)), "queue and journal share the IDs");

  // The next turn reads the same history back with moved timestamps.
  const next = [dated("user", "Thanks, now the invoice template.", later + 120_000), dated("assistant", "Here is the invoice template.", later + 121_000)];
  await emitTurn("run-next", [...kept, ...added.map(message => ({ ...message, timestamp: message.timestamp - 900 })), ...next]);
  assert.deepEqual(contents(queued()), contents(next));
  assert.equal(answers().length, 2, "moved timestamps do not journal the history again");
});

test("inline work of a quick second turn waits for the first one", async (t) => {
  const { api, baseDbPath, agentId, purposes, messages, emitTurn, store, sessionKey } = await runTurn(t, { deferPostTurnLlm: false });
  const processed = () => postTurnStore(store, sessionKey).readHooks().agent_end?.lastProcessedTurn;
  await waitFor(() => processed());
  const done = processed();
  const insights = () => purposes.filter(purpose => purpose === "conversation-insights").length;
  const known = insights();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  api._gate = () => gate;
  const first = [...messages,
    { role: "user", content: "The supplier meeting moves to the south office next week." },
    { role: "assistant", content: "Noted, supplier meeting in the south office." },
    { role: "user", content: "Please also order new badges for the visitors." },
    { role: "assistant", content: "I will order new visitor badges." },
  ];
  const second = [...first,
    { role: "user", content: "And reserve the large meeting room." },
    { role: "assistant", content: "The large meeting room is reserved." },
  ];
  await emitTurn("run-first", first);
  await waitFor(() => insights() === known + 1);
  await emitTurn("run-second", second);
  release();
  await waitFor(() => processed() === done + second.length - messages.length);
  assert.equal(insights(), known + 1, "the two turns of the second run wait for the next ones");
  const requester = { requesterAgentId: agentId, requesterWorkspaceKey: workspaceKeyFromContext({ agentId, workspaceDir: baseDbPath, sessionKey }) };
  const covered = store.readEpisodes(1000, requester).flatMap(episode => episode.memoryIds);
  assert.ok(covered.length >= second.length - 2);
  assert.equal(new Set(covered).size, covered.length, "no turn is in two episodes");
});

test("a full queue that takes a new turn during the drain neither stops the drain nor exceeds its cap", async () => {
  for (const outcome of [true, false, POST_TURN_RETRY_LATER]) {
    const base = makeTempDir("queue-cap-");
    let now = 1_766_500_000_000;
    for (let n = 0; n < POST_TURN_QUEUE_CAP; n++) enqueuePostTurnWork(base, "main", { n }, { now: now++ });
    const seen = [];
    const result = await drainPostTurnWork(base, "main", async ({ n }) => {
      seen.push(n);
      // Drops the entry in work and the one after it, which the drain has listed.
      if (n === 0) for (const added of ["a", "b"]) enqueuePostTurnWork(base, "main", { n: added }, { now: now++ });
      return outcome;
    }, { maxEntries: 5 });
    assert.deepEqual(seen, outcome === false ? [0] : [0, 2, 3, 4, 5], String(outcome));
    assert.equal(result.dropped, 0);
    assert.equal(countPostTurnWork(base, "main"), POST_TURN_QUEUE_CAP - (outcome === true ? 4 : 0));
  }
});
