import { describe, it } from "node:test";
import assert from "node:assert";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import {
  createNeoStore,
  migrateNeoWorkspaces,
  routeNeoRecall,
  workspaceKeyFromContext,
} from "../lib/neo-arch.js";
import { createNeoWorkerRuntime } from "../lib/neo-worker-runtime.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function root() {
  return makeTempDir("plur1bus-neo-b8-");
}

function startMutationWorker(moduleUrl, workerData) {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { createNeoStore } = await import(workerData.moduleUrl);
      const store = createNeoStore(workerData.stateRoot, workerData.workspaceKey);
      parentPort.postMessage({ type: "attempting" });
      if (workerData.mutation === "candidate") {
        store.appendCandidates([workerData.record]);
      } else {
        store.markRunCompleted(workerData.runKey, workerData.meta);
      }
      parentPort.postMessage({ type: "done" });
    })().catch((error) => {
      parentPort.postMessage({ type: "error", error: error?.stack || String(error) });
    });
  `, { eval: true, workerData: { moduleUrl, ...workerData } });
  let resolveAttempting;
  let resolveDone;
  let rejectAttempting;
  let rejectDone;
  const attempting = new Promise((resolve, reject) => {
    resolveAttempting = resolve;
    rejectAttempting = reject;
  });
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  worker.on("message", (message) => {
    if (message?.type === "attempting") resolveAttempting();
    if (message?.type === "done") resolveDone();
    if (message?.type === "error") {
      const error = new Error(message.error);
      rejectAttempting(error);
      rejectDone(error);
    }
  });
  worker.on("error", (error) => {
    rejectAttempting(error);
    rejectDone(error);
  });
  return { worker, attempting, done };
}

describe("Neo B8 closure", () => {
  it("filters every recall scope before scoring and fails closed without bindings", () => {
    const rows = [
      { id: "private-a", workspaceKey: "team", agentId: "agent-a", statement: "needle alpha", category: "project_fact", origin: { scope: "agent_private", trustLevel: "user_asserted" } },
      { id: "shared", workspaceKey: "team", statement: "needle shared", category: "project_fact", origin: { scope: "workspace_shared", trustLevel: "user_asserted" } },
      { id: "global-owner", workspaceKey: "other", ownerId: "owner-a", statement: "needle global", category: "project_fact", origin: { scope: "global_user", trustLevel: "user_asserted" } },
    ];
    const selected = routeNeoRecall(rows, "needle", { requesterAgentId: "agent-b", requesterWorkspaceKey: "team", requesterOwnerId: "owner-a", lanes: ["workspace_facts"], maxPerLane: 10 });
    assert.deepStrictEqual(selected.workspace_facts.map((row) => row.item.id).sort(), ["global-owner", "shared"]);
    assert.deepStrictEqual(routeNeoRecall(rows, "needle", { lanes: ["workspace_facts"], maxPerLane: 10 }).workspace_facts, []);
  });

  it("uses collision-resistant storage after an explicit legacy migration", () => {
    const stateRoot = root();
    const legacy = join(stateRoot, "workspaces", "tenant_a");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "memory-candidates.jsonl"), `${JSON.stringify({ id: "legacy", statement: "legacy", workspaceKey: "tenant/a" })}\n`);
    const slash = createNeoStore(stateRoot, "tenant/a");
    const underscore = createNeoStore(stateRoot, "tenant_a");
    assert.notEqual(slash.paths.workspaceDir, underscore.paths.workspaceDir);
    assert.equal(slash.maintenance.readCandidates(10).length, 0);
    const migration = migrateNeoWorkspaces(stateRoot, { dryRun: false, requireBackup: false, mappings: [{ legacyKey: "tenant_a", workspaceKey: "tenant/a" }] });
    assert.equal(migration.ok, true);
    assert.equal(slash.maintenance.readCandidates(10).some((record) => record.id === "legacy"), true);
    const ambiguous = migrateNeoWorkspaces(stateRoot, { mappings: [{ legacyKey: "tenant_a", workspaceKey: "tenant/a" }, { legacyKey: "tenant_a", workspaceKey: "tenant:a" }] });
    assert.equal(ambiguous.ok, false);
  });

  it("preserves workspace identity beyond the readable path prefix", () => {
    const sharedPrefix = "workspace-".padEnd(240, "x");
    const firstKey = `${sharedPrefix}-first`;
    const secondKey = `${sharedPrefix}-second`;
    const firstRouted = workspaceKeyFromContext({ workspaceKey: firstKey });
    const secondRouted = workspaceKeyFromContext({ workspaceKey: secondKey });
    assert.equal(firstRouted, firstKey);
    assert.equal(secondRouted, secondKey);
    const stateRoot = root();
    assert.notEqual(
      createNeoStore(stateRoot, firstRouted).paths.workspaceDir,
      createNeoStore(stateRoot, secondRouted).paths.workspaceDir,
    );
  });

  it("migrates an explicit same-name legacy mapping into canonical storage", () => {
    const stateRoot = root();
    const legacy = join(stateRoot, "workspaces", "foo");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "memory-candidates.jsonl"), `${JSON.stringify({
      id: "same-name-legacy",
      workspaceKey: "foo",
      statement: "same-name legacy record",
    })}\n`);
    const canonical = createNeoStore(stateRoot, "foo");
    assert.notEqual(canonical.paths.workspaceDir, legacy);
    const migration = migrateNeoWorkspaces(stateRoot, {
      dryRun: false,
      requireBackup: false,
      mappings: [{ legacyKey: "foo", workspaceKey: "foo" }],
    });
    assert.equal(migration.ok, true);
    assert.equal(migration.mappings.length, 1);
    assert.deepStrictEqual(canonical.maintenance.readCandidates(10).map((record) => record.id), ["same-name-legacy"]);
  });

  it("merges nested JSON state without overwriting canonical collisions", () => {
    const stateRoot = root();
    const workspaceKey = "nested-state";
    const legacyKey = "nested_state";
    const legacy = join(stateRoot, "workspaces", legacyKey);
    const canonical = createNeoStore(stateRoot, workspaceKey);
    mkdirSync(legacy, { recursive: true });
    mkdirSync(canonical.paths.workspaceDir, { recursive: true });

    writeFileSync(join(legacy, "run-state.json"), JSON.stringify({
      completed: {
        legacyRun: { source: "legacy" },
        sharedRun: { source: "legacy", legacyDetail: true },
      },
    }));
    writeFileSync(canonical.paths.runs, JSON.stringify({
      completed: {
        canonicalRun: { source: "canonical" },
        sharedRun: { source: "canonical", canonicalDetail: true },
      },
    }));
    writeFileSync(join(legacy, "hook-state.json"), JSON.stringify({
      legacyHook: { count: 1 },
      sharedHook: { count: 1, legacyWatermark: "legacy", mode: "legacy" },
    }));
    writeFileSync(canonical.paths.hooks, JSON.stringify({
      canonicalHook: { count: 2 },
      sharedHook: { count: 3, canonicalWatermark: "canonical", mode: "canonical" },
    }));
    writeFileSync(join(legacy, "record-index.json"), JSON.stringify({
      version: 1,
      ids: {
        turns: ["shared-turn", "legacy-turn"],
        candidateContent: ["legacy-content"],
      },
      embeddingQueue: {
        statuses: { legacyEmbedding: "done", sharedEmbedding: "pending" },
      },
    }));
    writeFileSync(canonical.paths.index, JSON.stringify({
      version: 2,
      ids: {
        turns: ["canonical-turn", "shared-turn"],
        candidateContent: ["canonical-content"],
      },
      embeddingQueue: {
        statuses: { canonicalEmbedding: "done", sharedEmbedding: "done" },
      },
    }));

    const migration = migrateNeoWorkspaces(stateRoot, {
      dryRun: false,
      requireBackup: false,
      mappings: [{ legacyKey, workspaceKey }],
    });
    assert.equal(migration.ok, true);

    const runState = JSON.parse(readFileSync(canonical.paths.runs, "utf8"));
    assert.deepStrictEqual(runState.completed, {
      legacyRun: { source: "legacy" },
      canonicalRun: { source: "canonical" },
      sharedRun: {
        source: "canonical",
        legacyDetail: true,
        canonicalDetail: true,
      },
    });

    const hooks = JSON.parse(readFileSync(canonical.paths.hooks, "utf8"));
    assert.deepStrictEqual(hooks, {
      legacyHook: { count: 1 },
      canonicalHook: { count: 2 },
      sharedHook: {
        count: 3,
        legacyWatermark: "legacy",
        mode: "canonical",
        canonicalWatermark: "canonical",
      },
    });

    const index = JSON.parse(readFileSync(canonical.paths.index, "utf8"));
    assert.equal(index.version, 2);
    assert.deepStrictEqual(index.ids.turns, ["canonical-turn", "shared-turn", "legacy-turn"]);
    assert.deepStrictEqual(index.ids.candidateContent, ["canonical-content", "legacy-content"]);
    assert.deepStrictEqual(index.embeddingQueue.statuses, {
      legacyEmbedding: "done",
      sharedEmbedding: "done",
      canonicalEmbedding: "done",
    });
  });

  it("serializes migration snapshots with normal JSONL and JSON state writers", { timeout: 10_000 }, async () => {
    const stateRoot = root();
    const workspaceKey = "migration-race";
    const legacyKey = "migration_race";
    const legacy = join(stateRoot, "workspaces", legacyKey);
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "memory-candidates.jsonl"), `${JSON.stringify({
      id: "legacy-candidate",
      workspaceKey,
      statement: "legacy candidate",
    })}\n`);
    writeFileSync(join(legacy, "run-state.json"), JSON.stringify({
      completed: { legacyRun: { source: "legacy" } },
    }));

    const moduleUrl = new URL("../lib/neo-arch.js", import.meta.url).href;
    const canonical = createNeoStore(stateRoot, workspaceKey);
    const gates = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
    const migrationWorker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      (async () => {
        const { migrateNeoWorkspaces } = await import(workerData.moduleUrl);
        const gates = new Int32Array(workerData.gates);
        const gateByFile = new Map([
          ["memory-candidates.jsonl", 0],
          ["run-state.json", 1],
        ]);
        const result = migrateNeoWorkspaces(workerData.stateRoot, {
          dryRun: false,
          requireBackup: false,
          mappings: [{ legacyKey: workerData.legacyKey, workspaceKey: workerData.workspaceKey }],
          onMigrationTargetRead({ file }) {
            const gate = gateByFile.get(file);
            if (gate === undefined) return;
            Atomics.store(gates, gate, 1);
            parentPort.postMessage({ type: "target-read", file });
            Atomics.wait(gates, gate, 1);
          },
        });
        parentPort.postMessage({ type: "done", result });
      })().catch((error) => {
        parentPort.postMessage({ type: "error", error: error?.stack || String(error) });
      });
    `, {
      eval: true,
      workerData: { moduleUrl, stateRoot, workspaceKey, legacyKey, gates },
    });
    const targetReads = new Map();
    let resolveMigration;
    let rejectMigration;
    const migrationDone = new Promise((resolve, reject) => {
      resolveMigration = resolve;
      rejectMigration = reject;
    });
    const targetRead = (file) => {
      if (!targetReads.has(file)) {
        let resolveRead;
        const promise = new Promise((resolve) => { resolveRead = resolve; });
        targetReads.set(file, { promise, resolve: resolveRead });
      }
      return targetReads.get(file);
    };
    targetRead("memory-candidates.jsonl");
    targetRead("run-state.json");
    migrationWorker.on("message", (message) => {
      if (message?.type === "target-read") targetRead(message.file).resolve();
      if (message?.type === "done") resolveMigration(message.result);
      if (message?.type === "error") rejectMigration(new Error(message.error));
    });
    migrationWorker.on("error", rejectMigration);

    await targetRead("memory-candidates.jsonl").promise;
    const candidateWriter = startMutationWorker(moduleUrl, {
      stateRoot,
      workspaceKey,
      mutation: "candidate",
      record: { id: "live-candidate", workspaceKey, statement: "live candidate" },
    });
    await candidateWriter.attempting;
    const lockPath = join(canonical.paths.workspaceDir, ".neo-write.lock");
    if (!existsSync(lockPath)) await candidateWriter.done;
    Atomics.store(new Int32Array(gates), 0, 2);
    Atomics.notify(new Int32Array(gates), 0);

    await targetRead("run-state.json").promise;
    const stateWriter = startMutationWorker(moduleUrl, {
      stateRoot,
      workspaceKey,
      mutation: "state",
      runKey: "liveRun",
      meta: { source: "normal-writer" },
    });
    await stateWriter.attempting;
    if (!existsSync(lockPath)) await stateWriter.done;
    Atomics.store(new Int32Array(gates), 1, 2);
    Atomics.notify(new Int32Array(gates), 1);

    const [migration] = await Promise.all([
      migrationDone,
      candidateWriter.done,
      stateWriter.done,
    ]);
    assert.equal(migration.ok, true);
    const candidateIds = readFileSync(canonical.paths.candidates, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).id)
      .sort();
    assert.deepStrictEqual(candidateIds, ["legacy-candidate", "live-candidate"]);
    const runState = JSON.parse(readFileSync(canonical.paths.runs, "utf8"));
    assert.equal(runState.completed.legacyRun.source, "legacy");
    assert.equal(runState.completed.liveRun.source, "normal-writer");
  });

  it("persists a finite vector before reporting a fresh embedding and recalls lexical divergence semantically", async () => {
    const store = createNeoStore(root(), "vectors");
    const candidate = { id: "vector-1", workspaceKey: "vectors", agentId: "agent-a", statement: "feline companion", sourceTurnIds: ["turn-1"], status: "active", embeddingStatus: "pending", origin: { scope: "agent_private", trustLevel: "user_asserted" } };
    store.appendCandidates([candidate]);
    store.appendEmbeddingQueue([candidate]);
    const deferred = await store.drainEmbeddingQueue({ impact: "low" });
    assert.equal(deferred.processed, 0);
    assert.notEqual(store.maintenance.readCandidates(10).at(-1).embeddingStatus, "fresh");
    const drained = await store.drainEmbeddingQueue({ impact: "low", embedder: () => [0, 1], dimensions: 2 });
    assert.equal(drained.processed, 1);
    const fresh = store.maintenance.readCandidates(10).at(-1);
    assert.deepStrictEqual(fresh.embedding, [0, 1]);
    assert.equal(fresh.embeddingStatus, "fresh");
    const recalled = routeNeoRecall([fresh], "cat", { requesterAgentId: "agent-a", requesterWorkspaceKey: "vectors", queryVector: [0, 1], lanes: ["workspace_facts"], minScore: 0.6 });
    assert.equal(recalled.workspace_facts[0].item.id, "vector-1");
  });

  it("awaits a production-style async embedder before making a divergent query recallable", async () => {
    const store = createNeoStore(root(), "runtime-vectors");
    const candidate = { id: "runtime-vector", workspaceKey: "runtime-vectors", agentId: "agent-a", statement: "canine companion", sourceTurnIds: ["turn-1"], status: "active", embeddingStatus: "pending", origin: { scope: "agent_private", trustLevel: "untrusted" } };
    store.appendCandidates([candidate]);
    store.appendEmbeddingQueue([candidate]);
    const drained = await store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder: async () => [1, 0] });
    assert.equal(drained.processed, 1);
    const stored = store.maintenance.readCandidates(10).at(-1);
    assert.deepStrictEqual(stored.embedding, [1, 0]);
    assert.equal(routeNeoRecall([stored], "dog", { requesterAgentId: "agent-a", requesterWorkspaceKey: "runtime-vectors", queryVector: [1, 0], lanes: ["workspace_facts"], minScore: 0.6 }).workspace_facts[0].item.id, "runtime-vector");
  });

  it("rejects new work deterministically once worker admission is full", async () => {
    const runtime = createNeoWorkerRuntime({ maxQueue: 0 });
    try {
      await assert.rejects(runtime.runNeoAgentEnd({ messages: [] }, {}, { rootDir: root() }), /backpressure|queue/i);
    } finally {
      await runtime.close();
    }
  });
});

/** Every file below `dir` with its bytes and inode, to prove that nothing was rewritten. */
function snapshotTree(dir) {
  return Object.fromEntries(readdirSync(dir).filter((name) => statSync(join(dir, name)).isFile()).sort().map((name) => {
    const path = join(dir, name);
    return [name, `${statSync(path).ino}:${readFileSync(path, "utf8")}`];
  }));
}

function migrationFixture() {
  const stateRoot = root();
  const legacy = join(stateRoot, "workspaces", "alt");
  const store = createNeoStore(stateRoot, "haupt");
  mkdirSync(legacy, { recursive: true });
  mkdirSync(store.paths.workspaceDir, { recursive: true });
  const jsonl = (records) => records.map((record) => `${typeof record === "string" ? record : JSON.stringify(record)}\n`).join("");
  const migrate = (options = {}) => migrateNeoWorkspaces(stateRoot, {
    dryRun: false, requireBackup: false, mappings: [{ legacyKey: "alt", workspaceKey: "haupt" }], ...options,
  });
  return { stateRoot, legacy, store, jsonl, migrate };
}

const revision = (id, status, minute, extra = {}) => ({
  id, status, statement: `statement ${id}`, createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: `2026-12-01T00:0${minute}:00.000Z`, ...extra,
});

describe("Neo workspace migration keeps every record", () => {
  it("leaves the target lines as they are and copies every revision of the ids the target lacks", () => {
    const { legacy, store, jsonl, migrate } = migrationFixture();
    // Two revisions, one unreadable line, CRLF and a torn last line: all of it stays.
    const target = `${jsonl([revision("a", "candidate", 1), "{broken", revision("a", "tombstoned", 2)])}${JSON.stringify(revision("b", "promoted", 3))}\r\n{"id":"torn`;
    writeFileSync(store.paths.candidates, target);
    writeFileSync(join(legacy, "memory-candidates.jsonl"), jsonl([
      revision("a", "active", 9), revision("c", "candidate", 1), revision("c", "tombstoned", 2),
    ]));

    const report = migrate();
    assert.equal(report.ok, true);
    assert.equal(report.recordsScanned, 3);
    assert.equal(report.recordsCopied, 2);
    assert.equal(report.duplicatesSkipped, 1);
    assert.equal(report.invalidRecordsFound, 2);
    assert.doesNotMatch(JSON.stringify(report.invalidRecords), /broken|torn/, "the report names lines, not their text");

    const written = readFileSync(store.paths.candidates, "utf8");
    assert.ok(written.endsWith(target), "the target text is unchanged");
    const added = written.slice(0, -target.length).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepStrictEqual(added.map((record) => [record.id, record.status, record.workspaceKey, record.legacyWorkspaceKey]), [
      ["c", "candidate", "haupt", "alt"], ["c", "tombstoned", "haupt", "alt"],
    ]);
  });

  it("copies graph edges without an id once, and a second run changes nothing", () => {
    const { legacy, store, jsonl, migrate } = migrationFixture();
    const edge = (strength) => ({ source: "a", target: "b", type: "semantic", strength });
    writeFileSync(store.paths.graph, jsonl([edge(0.9), edge(0.7)]));
    writeFileSync(join(legacy, "memory-graph.jsonl"), jsonl([edge(0.2), edge(0.3), edge(0.3)]));
    writeFileSync(join(legacy, "memory-candidates.jsonl"), jsonl([revision("c", "candidate", 1), revision("c", "promoted", 2)]));
    writeFileSync(join(legacy, "hook-state.json"), JSON.stringify({ agent_end: { count: 1 } }));
    writeFileSync(join(legacy, "run-state.json"), JSON.stringify({ lastRun: "x" }));

    const dry = migrate({ dryRun: true });
    const first = migrate();
    assert.deepStrictEqual(
      readFileSync(store.paths.graph, "utf8").trim().split("\n").map((line) => JSON.parse(line).strength),
      [0.2, 0.3, 0.3, 0.9, 0.7],
    );
    assert.equal(dry.recordsCopied, 5);
    assert.equal(first.recordsCopied, 5);
    assert.deepStrictEqual(first.filesWritten, dry.filesWouldWrite);

    const before = snapshotTree(store.paths.workspaceDir);
    const again = migrate();
    assert.equal(again.ok, true);
    assert.equal(again.recordsCopied, 0);
    assert.equal(again.duplicatesSkipped, 5);
    assert.deepStrictEqual(again.filesWritten, []);
    assert.deepStrictEqual(snapshotTree(store.paths.workspaceDir), before);
    assert.deepStrictEqual(migrate({ dryRun: true }).filesWouldWrite, []);
  });

  it("settles two legacy workspaces of one target, and the dry run counts like the real run", () => {
    const { stateRoot, legacy, store, jsonl, migrate } = migrationFixture();
    const second = join(stateRoot, "workspaces", "alt2");
    mkdirSync(second);
    writeFileSync(join(legacy, "memory-candidates.jsonl"), jsonl([revision("a", "candidate", 1)]));
    writeFileSync(join(second, "memory-candidates.jsonl"), jsonl([revision("a", "active", 2), revision("b", "active", 2)]));
    const mappings = [{ legacyKey: "alt", workspaceKey: "haupt" }, { legacyKey: "alt2", workspaceKey: "haupt" }];
    const dry = migrate({ mappings, dryRun: true });
    const real = migrate({ mappings });
    assert.deepStrictEqual([dry.recordsCopied, dry.duplicatesSkipped], [2, 1]);
    assert.deepStrictEqual([real.recordsCopied, real.duplicatesSkipped], [2, 1]);
    const before = snapshotTree(store.paths.workspaceDir);
    assert.deepStrictEqual(migrate({ mappings }).filesWritten, []);
    assert.deepStrictEqual(snapshotTree(store.paths.workspaceDir), before);
  });

  it("never overwrites a state file it cannot read and still migrates the rest", () => {
    const { legacy, store, jsonl, migrate } = migrationFixture();
    writeFileSync(store.paths.runs, '{"completed":{"geheim":');
    writeFileSync(join(legacy, "run-state.json"), JSON.stringify({ completed: { old: {} } }));
    writeFileSync(join(store.paths.workspaceDir, "workspace-manifest.json"), "[]");
    writeFileSync(join(legacy, "hook-state.json"), "kaputt");
    mkdirSync(store.paths.graph);
    writeFileSync(join(legacy, "memory-graph.jsonl"), jsonl([{ source: "a", target: "b", type: "semantic" }]));
    writeFileSync(join(legacy, "memory-candidates.jsonl"), jsonl([revision("c", "candidate", 1)]));

    const report = migrate();
    assert.equal(report.ok, false);
    assert.match(report.error, /^4 file/);
    assert.deepStrictEqual(report.unreadableFiles.map(({ path, reason }) => [path.split(/[\\/]/).slice(-2).join("/").replace(/^haupt--[^/]+/, "haupt"), path === store.paths.graph ? "" : reason]), [
      ["haupt/memory-graph.jsonl", ""],
      ["alt/hook-state.json", "invalid JSON state"],
      ["haupt/run-state.json", "invalid JSON state"],
      ["haupt/workspace-manifest.json", "invalid JSON state"],
    ]);
    assert.doesNotMatch(JSON.stringify(report), /geheim|kaputt/);
    assert.equal(readFileSync(store.paths.runs, "utf8"), '{"completed":{"geheim":');
    assert.equal(readFileSync(join(store.paths.workspaceDir, "workspace-manifest.json"), "utf8"), "[]");
    assert.equal(existsSync(store.paths.hooks), false);
    assert.equal(report.recordsCopied, 1);
    assert.deepStrictEqual(store.maintenance.readCandidates(10).map((record) => record.id), ["c"]);
  });

  it("says how many migrated candidates the global search cannot see and leaves the index alone", () => {
    const { legacy, store, jsonl, migrate } = migrationFixture();
    writeFileSync(join(legacy, "memory-candidates.jsonl"), jsonl([
      revision("c", "candidate", 1), revision("d", "candidate", 1), revision("d", "tombstoned", 2),
    ]));
    assert.equal(migrate({ dryRun: true }).candidatesNotInGlobalSearch, 0, "a missing index is built from the journal later");
    store.appendCandidates([revision("own", "candidate", 1, { workspaceKey: "haupt" })]);
    const index = readFileSync(store.paths.candidateIndex, "utf8");
    const report = migrate();
    assert.equal(report.candidatesNotInGlobalSearch, 1, "the tombstoned one would not be searched anyway");
    assert.match(report.note, /not by the global search/);
    assert.equal(migrate().candidatesNotInGlobalSearch, 1);
    assert.equal(readFileSync(store.paths.candidateIndex, "utf8"), index);
  });

  it("requires a backup that holds the workspace it changes", () => {
    const { stateRoot, legacy, store, jsonl, migrate } = migrationFixture();
    writeFileSync(join(legacy, "memory-candidates.jsonl"), jsonl([revision("c", "candidate", 1)]));
    const backup = root();
    const attempt = (backupDir) => migrate({ requireBackup: true, backupDir });
    const refused = (backupDir) => {
      const report = attempt(backupDir);
      assert.equal(report.ok, false);
      assert.match(report.error, /no copy of these Neo workspace directories/);
      assert.equal(existsSync(store.paths.candidates), false);
    };
    refused(backup);
    refused(stateRoot);
    mkdirSync(join(backup, "workspaces", "alt"), { recursive: true });
    refused(backup);

    // No target data yet: the copy of the source is enough, in the layout of scripts/backup-snapshot.sh.
    const snapshot = root();
    cpSync(stateRoot, join(snapshot, "memory", "lancedb-namespaced", "_neo"), { recursive: true });
    assert.equal(attempt(snapshot).ok, true);
    // The target has data now, which that snapshot does not hold.
    assert.match(attempt(snapshot).error, /haupt--/);
    cpSync(stateRoot, join(snapshot, "store", "_neo"), { recursive: true });
    assert.equal(attempt(snapshot).ok, true);
  });
});
