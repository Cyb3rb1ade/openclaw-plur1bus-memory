// A partition of a nightly job that fails must not cost the others their run,
// and a locked Neo store must not stop the event loop.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { createJobRegistry } from "../engine/jobs/job-registry.js";
import { createStubHost } from "../lib/host-services.js";
import { describeError } from "../lib/log-redact.js";
import { summarizeRemReply } from "../lib/internal-cron-reply.js";
import { cronOutput, jobStatus } from "../lib/job-output.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { logReconsolidationEvent, rewriteGraphEdges } from "../lib/safe-update.js";
import { sharedMemoryUnsupportedError } from "../lib/shared-memory-pool.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "main";
const db = { init: async () => {}, table: null };

function setup({ privateError, sharedError, commandStore, isShutdown = false, optimized = { ok: true, ms: 1 }, expireStaleReviews } = {}) {
  const lines = [], calls = [];
  const lease = (scope, error) => async (_ctx, fn) => {
    calls.push(scope);
    if (error) throw error;
    return fn(db);
  };
  const base = createStubHost();
  const logger = { debug() {}, info: line => lines.push(String(line)), warn: line => lines.push(String(line)), error: line => lines.push(String(line)) };
  const host = { ...base, logger };
  const root = makeTempDir("nightly-");
  const workspaceDir = join(root, "ws");
  mkdirSync(workspaceDir);
  const jobs = createJobRegistry({ host, jobsRoot: join(root, "jobs") });
  const body = createInternalJobBodies({
    host, cfg: {}, callLlm: async () => "{}", neoGlobalRecall: { maxCandidates: 20_000 }, normalizedEmbeddingCfg: { provider: "openai" },
    mergingEnabled: true, remPatternLlmCfg: { baseUrl: "https://llm.example/v1", apiKey: "fixture", model: "m" }, dreamNarrativeCfg: { enabled: false },
    pool: { withDb: lease("private", privateError) },
    sharedMemoryPool: { isShutdown, withUserDb: lease("user", sharedError) },
    userReceipts: () => createNeoStore(join(root, "receipts"), "owner"),
    memoryDbAdapter: { async optimizeTable() { calls.push("optimize"); return optimized; } },
    createOwnerBoundNeoStore: partition => createNeoStore(join(root, "neo"), partition.scope),
    createPartitionScopedDb: raw => raw,
    createOwnerBoundTarget: () => ({ workspaceDir }), createOwnerBoundMemoryStore: () => ({}), resolveTemperamentName: () => "",
    formatJsonCommandResult: value => value, expireStaleReviews,
  });
  jobs.bind("consolidate-daily", body);
  jobs.bind("rem-dream", body);
  const store = commandStore ?? createNeoStore(join(root, "neo"), agentId);
  const run = name => jobs.run(name, agentId, { input: {
    commandCtx: { agentId, workspaceDir }, commandStore: store, tokens: [],
    memoryCtx: { agentId, workspaceDir, userPrincipal: `user:v1:${"a".repeat(64)}` },
  } });
  return { run, calls, lines };
}

function holdLock(store) {
  const lock = join(store.paths.workspaceDir, ".neo-write.lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }));
  // Never fires while a writer blocks the event loop.
  setTimeout(() => rmSync(lock, { recursive: true, force: true }), 100);
}

test("consolidate-daily runs the other partitions and the maintenance when one fails", async () => {
  const privateError = Object.assign(new Error("ENOTDIR: /secret/path"), { code: "ENOTDIR" });
  const { run, calls, lines } = setup({ privateError });
  const result = await run("consolidate-daily");
  assert.deepEqual([...new Set(calls)], ["private", "user", "optimize"]);
  assert.equal(result.outcome, "failed", "the run stays visibly incomplete");
  assert.equal(result.error, privateError);
  const warnings = lines.filter(line => /partition failed/.test(line));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /consolidate-daily\[main\/agent-private\]/);
  assert.doesNotMatch(lines.join("\n"), /secret/);
  assert.match(lines.find(line => line.includes("internal consolidate-daily[main]:")), /"failed":true/);
});

test("consolidate-daily says why the table was not optimized", async () => {
  const failure = describeError(new Error("filter text = 'secret'"));
  for (const [optimized, reason] of [
    [{ ok: false, reason: "busy: optimize lock held by pid 4711", busy: true, foreignLock: true }, "busy"],
    [{ ok: false, reason: "no-table" }, "no-table"],
    [{ ok: false, reason: failure }, failure],
  ]) {
    const { run } = setup({ optimized });
    const { output } = await run("consolidate-daily");
    assert.deepEqual(output.lancedbOptimize, { ok: false, reason });
    assert.deepEqual(JSON.parse(cronOutput("consolidate-daily", { text: JSON.stringify(output) }).text).lancedbOptimize, { ok: false, reason });
  }
});

test("rem-dream runs the partitions after a failed one and then reports the failure", async () => {
  const privateError = new Error("store broken");
  const { run, calls, lines } = setup({ privateError });
  const result = await run("rem-dream");
  assert.deepEqual(calls, ["private", "user"]);
  assert.equal(result.outcome, "failed");
  assert.equal(result.error, privateError);
  assert.equal(lines.filter(line => /rem-dream\[main\/agent-private\] partition failed/.test(line)).length, 1);
  assert.deepEqual(jobStatus("rem-dream", summarizeRemReply([{ scope: "user", failed: true }], undefined)).partitions, [{ scope: "user", failed: true }]);
});

test("a platform without shared memory skips its partition, a shutdown still ends the job", async () => {
  const unsupported = await setup({ sharedError: sharedMemoryUnsupportedError() }).run("consolidate-daily");
  assert.equal(unsupported.outcome, "completed");
  assert.deepEqual(unsupported.output.partitionResults[1], { scope: "user", result: { skipped: true, reason: "unavailable" } });
  const refused = await setup({ sharedError: sharedMemoryUnsupportedError("unsafe-root") }).run("consolidate-daily");
  assert.equal(refused.outcome, "failed");
  const closing = setup({ privateError: new Error("AgentDbPool is shutdown"), isShutdown: true });
  assert.equal((await closing.run("consolidate-daily")).outcome, "failed");
  assert.deepEqual(closing.calls, ["private"]);
});

test("a job that failed without an error of its own is reported by its reason", async () => {
  const ctx = { agentId, workspaceDir: makeTempDir("nightly-cmd-"), userId: "u", chatId: "c", chatKind: "private" };
  const run = createPlur1busCommandRunner({
    baseDbPath: makeTempDir("nightly-db-"), cfg: {}, host: createStubHost(), checkArgsLength: () => null,
    jobs: { bind() {}, run: async () => ({ outcome: "failed", reason: "all_partitions_failed", output: {} }) },
    parsePlur1busArgs: () => ["internal", "skill-miner"], getNeoStore: () => ({}),
    knownPlur1busActions: new Set(["internal"]), obsidianActionNames: new Set(),
    resolveRegisteredMemoryContext: () => ctx, resolveCommandLocale: () => ({ lang: "en" }),
    checkAuth: () => null, isDestructiveAction: () => false,
    workspacePolicyGuard: { decision: () => ({ allowed: true }) },
    commandOption: () => "", formatJsonCommandResult: value => value, pool: {},
  });
  await assert.rejects(run(ctx), { message: "skill-miner failed: all_partitions_failed" });
});

test("the nightly compaction waits for a locked Neo store without blocking and is not lost", async () => {
  const store = createNeoStore(makeTempDir("nightly-lock-"), agentId);
  store.appendCandidates([{ id: "11111111-1111-4111-8111-111111111111", content: "A synthetic note", agentId }]);
  // The step before waits for the lock as well, so take it when the job asks for this one.
  const commandStore = { ...store };
  for (const name of ["compactCandidateIndex", "compactVectors"]) {
    let held = false;
    Object.defineProperty(commandStore, name, { get() {
      if (!held) holdLock(store);
      held = true;
      return store[name];
    } });
  }
  const { run } = setup({ commandStore });
  const { output, outcome } = await run("consolidate-daily");
  assert.equal(outcome, "completed");
  for (const step of ["candidateIndex", "vectorCompaction"]) {
    assert.ok(output[step], step);
    assert.equal(output[step].error, undefined, step);
  }
});

test("the edge and event writes of a memory update wait for the lock without blocking", async () => {
  const store = createNeoStore(makeTempDir("nightly-lock-"), agentId);
  const [oldId, newId, other] = [1, 2, 3].map(n => `${n}`.repeat(8) + "-1111-4111-8111-111111111111");
  const edge = { source: oldId, target: other, type: "semantic", strength: 0.9, agentId, scope: "agent-private" };
  const warnings = [];
  const logger = { warn: line => warnings.push(line), debug() {} };
  holdLock(store);
  const { rewritten } = await rewriteGraphEdges({ ...store, readGraphEdges: () => [edge] }, oldId, newId, { logger });
  assert.equal(rewritten, 1);
  holdLock(store);
  await logReconsolidationEvent(store, { idempotencyKey: "event-1" }, { logger });
  assert.equal(store.readReconsolidationEvents().length, 1);
  assert.deepEqual(warnings, []);
});

test("7.29.6 consolidate-daily expires old review bundles of its agent, and a failure there costs nothing else", async () => {
  const agents = [];
  const done = setup({ expireStaleReviews: async id => { agents.push(id); return { expired: 3, errors: 0 }; } });
  assert.deepEqual((await done.run("consolidate-daily")).output.reviewExpiry, { expired: 3, errors: 0 });
  assert.deepEqual(agents, [agentId]);

  const failing = setup({ expireStaleReviews: async () => { throw new Error("private detail"); } });
  const { output } = await failing.run("consolidate-daily");
  assert.ok(output.reviewExpiry.error);
  assert.ok(failing.calls.includes("optimize"));
  assert.ok(failing.lines.some(line => /review expiry failed/.test(line)));
  assert.equal(failing.lines.some(line => line.includes("private detail")), false);

  // Without the Obsidian bridge there is nothing to report.
  assert.equal("reviewExpiry" in (await setup().run("consolidate-daily")).output, false);
});
