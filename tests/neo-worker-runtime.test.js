import { describe, it } from "node:test";
import assert from "node:assert";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { createNeoStore, releaseNeoLocksOfThread } from "../lib/neo-arch.js";
import { createNeoWorkerRuntime } from "../lib/neo-worker-runtime.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function makeRoot(prefix = "plur1bus-neo-worker-") {
  return makeTempDir(prefix);
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8").trim();
  if (!text) return [];
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function latestById(records) {
  const byId = new Map();
  for (const record of records) {
    if (record?.id) byId.set(record.id, record);
  }
  return [...byId.values()];
}

describe("neo worker runtime", () => {
  it("captures agent_end messages in a worker and returns counts", async () => {
    const rootDir = makeRoot("plur1bus-neo-worker-capture-");
    const runtime = createNeoWorkerRuntime();
    try {
      const result = await runtime.runNeoAgentEnd(
        {
          workspaceKey: "workspace-runtime",
          sessionId: "session-runtime-001",
          messages: [
            {
              role: "assistant",
              content: "I will capture Neo worker runtime facts in JSONL.",
            },
            {
              role: "user",
              content: "Always keep the worker runtime path enabled for Neo capture.",
            },
          ],
        },
        { agentId: "bernhardine" },
        {
          rootDir,
        },
      );

      // 7.12.24: Phasenzeiten haengen am Ergebnis; Werte sind laufzeitabhaengig.
      const { timings, ...shape } = result;
      assert.deepStrictEqual(shape, {
        workspaceKey: "workspace-runtime",
        capture: {
          turns: 2,
          candidates: 2,
          reactions: 1,
          behaviorCards: 1,
          transcript: { turns: 2, candidates: 2, reactions: 1, behaviorCards: 1 },
        },
        drain: null,
      });
      for (const key of ["storeMs", "captureMs", "drainMs", "workerMs", "queueWaitMs", "spawnMs", "roundTripMs"]) {
        assert.ok(Number.isFinite(timings?.[key]) && timings[key] >= 0, `timings.${key}`);
      }

      const store = createNeoStore(rootDir, "workspace-runtime");
      assert.equal(readJsonl(store.paths.turns).length, 2);
      assert.equal(readJsonl(store.paths.candidates).length, 2);
      assert.equal(readJsonl(store.paths.reactions).length, 1);
      assert.equal(readJsonl(store.paths.behavior).length, 1);
      assert.equal(readJsonl(store.paths.embeddings).length, 5);
      assert.deepStrictEqual(store.readHooks(), {});
    } finally {
      await runtime.close();
    }
  });

  it("leaves embedding work deferred when no worker-safe embedder is configured", async () => {
    const rootDir = makeRoot("plur1bus-neo-worker-drain-");
    const runtime = createNeoWorkerRuntime();
    try {
      const result = await runtime.runNeoAgentEnd(
        {
          workspaceKey: "workspace-drain",
          sessionId: "session-drain-001",
          messages: [
            {
              role: "assistant",
              content: "The Neo worker drain should mark low impact capture records fresh.",
            },
            {
              role: "user",
              content: "Always run the drain outside the gateway main thread.",
            },
          ],
        },
        { agentId: "bernhardine" },
        {
          rootDir,
          embeddingDrainEnabled: true,
          embeddingDrainImpact: "low",
          embeddingDrainMaxItems: 20,
        },
      );

      assert.equal(result.workspaceKey, "workspace-drain");
      assert.deepStrictEqual(result.capture, {
        turns: 2,
        candidates: 2,
        reactions: 1,
        behaviorCards: 1,
        transcript: { turns: 2, candidates: 2, reactions: 1, behaviorCards: 1 },
      });
      assert.ok(result.drain);
      assert.equal(result.drain.processed, 0);
      assert.equal(result.drain.deferred, 5);
      assert.equal(result.drain.pending, 0);
      assert.equal(result.drain.skipped, 0);
      assert.equal(result.drain.parseErrors, 0);
      assert.ok(result.drain.queuePath.endsWith("embedding-queue.jsonl"));

      const store = createNeoStore(rootDir, "workspace-drain");
      assert.equal(latestById(readJsonl(store.paths.embeddings)).every((item) => item.status === "deferred"), true);
      assert.equal(latestById(store.maintenance.readTurns(10)).every((turn) => turn.embeddingStatus !== "fresh"), true);
      assert.equal(latestById(store.maintenance.readCandidates(10)).every((candidate) => candidate.embeddingStatus !== "fresh"), true);
      assert.equal(latestById(store.maintenance.readBehaviorCards(10)).every((card) => card.embeddingStatus !== "fresh"), true);
    } finally {
      await runtime.close();
    }
  });

  it("skips capture and defers drains without an embedder", async () => {
    const rootDir = makeRoot("plur1bus-neo-worker-drain-only-");
    const store = createNeoStore(rootDir, "workspace-drain-only");
    const candidate = {
      id: "mem-drain-only-001",
      workspaceKey: "workspace-drain-only",
      agentId: "bernhardine",
      statement: "Low impact prequeued memory.",
      sourceTurnIds: ["turn-prequeued-001"],
      status: "candidate",
      embeddingStatus: "pending",
      impact: "low",
    };
    store.appendCandidates([candidate]);
    store.appendEmbeddingQueue([candidate]);

    const runtime = createNeoWorkerRuntime();
    try {
      const result = await runtime.runNeoAgentEnd(
        { workspaceKey: "workspace-drain-only", messages: [] },
        { agentId: "bernhardine" },
        {
          rootDir,
          embeddingDrainEnabled: true,
          embeddingDrainImpact: "low",
          embeddingDrainMaxItems: 10,
        },
      );

      assert.deepStrictEqual(result.capture, {
        turns: 0,
        candidates: 0,
        reactions: 0,
        behaviorCards: 0,
        transcript: { turns: 0, candidates: 0, reactions: 0, behaviorCards: 0 },
      });
      assert.equal(result.drain.processed, 0);
      assert.equal(result.drain.deferred, 1);
      assert.equal(result.drain.pending, 0);
      assert.equal(readJsonl(store.paths.turns).length, 0);
      assert.notEqual(store.maintenance.readCandidates(10).at(-1).embeddingStatus, "fresh");
      assert.deepStrictEqual(store.readHooks(), {});
    } finally {
      await runtime.close();
    }
  });

  it("rejects worker errors and recreates the worker for the next job", async () => {
    const rootDir = makeRoot("plur1bus-neo-worker-error-");
    const runtime = createNeoWorkerRuntime();
    try {
      await assert.rejects(
        runtime.runNeoAgentEnd(
          { workspaceKey: "workspace-error", messages: [] },
          { agentId: "bernhardine" },
          { rootDir: "", embeddingDrainEnabled: true },
        ),
        /rootDir/,
      );

      const result = await runtime.runNeoAgentEnd(
        {
          workspaceKey: "workspace-error",
          sessionId: "session-after-error",
          messages: [{ role: "user", content: "Always recover the Neo worker after failed jobs." }],
        },
        { agentId: "bernhardine" },
        { rootDir },
      );

      assert.equal(result.workspaceKey, "workspace-error");
      assert.equal(result.capture.turns, 1);
      assert.equal(createNeoStore(rootDir, "workspace-error").maintenance.readTurns(10).length, 1);
    } finally {
      await runtime.close();
    }
  });

  it("terminates an aborted worker job and recreates the worker for the next job", async () => {
    const rootDir = makeRoot("plur1bus-neo-worker-abort-");
    const runtime = createNeoWorkerRuntime();
    assert.equal(runtime.warmUp(), true, "warmUp starts a worker thread");
    try {
      const controller = new AbortController();
      const pending = runtime.runNeoAgentEnd(
        {
          workspaceKey: "workspace-abort",
          sessionId: "session-abort",
          messages: [{ role: "user", content: "Always abort Neo worker jobs cleanly when requested." }],
        },
        { agentId: "bernhardine" },
        { rootDir, signal: controller.signal },
      );
      controller.abort();

      await assert.rejects(pending, /aborted|terminated/);

      const result = await runtime.runNeoAgentEnd(
        {
          workspaceKey: "workspace-abort",
          sessionId: "session-after-abort",
          messages: [{ role: "user", content: "Always recreate the Neo worker after abort." }],
        },
        { agentId: "bernhardine" },
        { rootDir },
      );

      assert.equal(result.workspaceKey, "workspace-abort");
      assert.equal(result.capture.turns, 1);
    } finally {
      await runtime.close();
    }
  });

  it("frees the write lock of a worker that was ended inside a write, and the next run completes the write", async () => {
    const rootDir = makeRoot("plur1bus-neo-worker-lock-");
    const warnings = [];
    const runtime = createNeoWorkerRuntime({ logger: { warn: (message) => warnings.push(message) } });
    const store = createNeoStore(rootDir, "workspace-lock");
    const lock = join(store.paths.workspaceDir, ".neo-write.lock");
    const count = 1_000;
    // Long enough inside the lock to be ended there.
    const event = {
      workspaceKey: "workspace-lock",
      sessionKey: "agent:bernhardine:lock",
      messages: Array.from({ length: count }, (_, i) => ({ role: "user", content: `Bitte merken: Der Schaltplan ${i} liegt im Regal ${i}.` })),
    };
    try {
      const controller = new AbortController();
      const pending = runtime.runNeoAgentEnd(event, { agentId: "bernhardine" }, { rootDir, signal: controller.signal });
      const rejected = assert.rejects(pending, /aborted|terminated/);
      while (!existsSync(join(lock, "owner.json"))) await new Promise((resolve) => setImmediate(resolve));
      controller.abort();
      await rejected;

      const again = await runtime.runNeoAgentEnd(event, { agentId: "bernhardine" }, { rootDir });
      assert.ok(warnings.some((message) => /released 1 write lock/.test(message)), warnings.join("\n"));
      assert.equal(again.capture.transcript.turns, count);
      assert.equal(latestById(readJsonl(store.paths.turns)).length, count);
      assert.equal(latestById(readJsonl(store.paths.candidates)).length, again.capture.transcript.candidates);
      assert.equal(existsSync(lock), false);
      store.recordHook("agent_end", {});
    } finally {
      await runtime.close();
    }
  });

  it("queues the records of a first capture that was ended before its queue entries", async () => {
    const rootDir = makeRoot("plur1bus-neo-worker-queue-");
    const runtime = createNeoWorkerRuntime();
    const { paths } = createNeoStore(rootDir, "workspace-queue");
    const capture = (sessionKey, content) => runtime.runNeoAgentEnd(
      { workspaceKey: "workspace-queue", sessionKey, messages: [{ role: "user", content }] }, { agentId: "bernhardine" }, { rootDir });
    const targets = () => readJsonl(paths.embeddings).map((entry) => entry.targetId).sort();
    try {
      await capture("agent:bernhardine:one", "Nein, das ist falsch. Du sollst immer zuerst fragen.");
      const expected = targets();
      assert.equal(expected.length, 3, "turn, candidate and behavior card");
      // The state a worker leaves when it is ended right after the journals.
      rmSync(paths.embeddings);
      rmSync(paths.index);

      await capture("agent:bernhardine:two", "Der Schaltplan liegt im Regal neben der Werkbank.");
      assert.deepEqual(expected.filter((id) => !targets().includes(id)), []);
      const count = targets().length;
      assert.equal(new Set(targets()).size, count);

      // Read back from a complete journal, nothing is queued twice.
      const index = JSON.parse(readFileSync(paths.index, "utf8"));
      writeFileSync(paths.index, JSON.stringify({ ...index, ids: { ...index.ids, scopedCandidateContent: [] } }));
      await capture("agent:bernhardine:two", "Der Schaltplan liegt im Regal neben der Werkbank.");
      assert.equal(targets().length, count);
    } finally {
      await runtime.close();
    }
  });

  it("frees only locks of the ended thread in this process", () => {
    const rootDir = makeRoot("plur1bus-neo-thread-lock-");
    const own = { nonce: "n", pid: process.pid, thread: 7, host: hostname() };
    const locks = {
      ended: own,
      otherThread: { ...own, thread: 8 },
      mainThread: { ...own, thread: 0 },
      otherProcess: { ...own, pid: process.ppid },
      otherHost: { ...own, host: "elsewhere" },
      earlierProcess: { ...own, procStart: { mono: 1 } },
      before7294: { ...own, thread: undefined },
    };
    const pathOf = (name) => join(rootDir, "workspaces", name, ".neo-write.lock");
    for (const [name, owner] of Object.entries(locks)) {
      mkdirSync(pathOf(name), { recursive: true });
      writeFileSync(join(pathOf(name), "owner.json"), JSON.stringify(owner));
    }
    mkdirSync(pathOf("noOwner"), { recursive: true });

    assert.equal(releaseNeoLocksOfThread(rootDir, 7), 1);
    assert.deepEqual([...Object.keys(locks), "noOwner"].filter((name) => !existsSync(pathOf(name))), ["ended"]);
    assert.equal(releaseNeoLocksOfThread(join(rootDir, "missing"), 7), 0);
  });

  it("removes every kind of temp file an ended write leaves, once it is old", () => {
    const rootDir = makeRoot("plur1bus-neo-temp-files-");
    const { workspaceDir } = createNeoStore(rootDir, "workspace-temp").paths;
    mkdirSync(workspaceDir, { recursive: true });
    const uuid = "0b7b0f0e-5a0c-4a57-9d3b-0d3c1c1f2a3b";
    const stale = [
      "turn-journal.jsonl.4242.1700000000000.tmp",
      `record-index.json.4242.1700000000000.${uuid}.tmp`,
      `vector-space.json.4242.${uuid}.tmp`,
      ".run-state.json.4242.0123456789ab.tmp",
    ];
    const fresh = `hook-state.json.4242.1700000000000.${uuid}.tmp`;
    const foreign = "notes.4242.tmp";
    const old = new Date(Date.now() - 60 * 60_000);
    for (const name of [...stale, fresh, foreign]) writeFileSync(join(workspaceDir, name), "{");
    for (const name of [...stale, foreign]) utimesSync(join(workspaceDir, name), old, old);

    createNeoStore(rootDir, "workspace-temp");
    assert.deepEqual([...stale, fresh, foreign].filter((name) => existsSync(join(workspaceDir, name))), [fresh, foreign]);
  });
});

it("Neo worker runner path leaves a plugin capture copy for the installed extension", async () => {
  const { stableNeoWorkerRunnerPath } = await import("../lib/neo-worker-runtime.js");
  const { join, sep } = await import("node:path");
  const state = join(sep, "root", ".openclaw");
  const capture = join(state, "tmp", "plugin-captures", "uuid", "captures", "openclaw-plugin-build-x", "package-0", "node_modules", "memory-lancedb-namespaced", "lib", "neo-worker-runner.js");
  const installed = join(state, "extensions", "memory-lancedb-namespaced", "lib", "neo-worker-runner.js");
  assert.equal(stableNeoWorkerRunnerPath(capture, (path) => path === installed), installed);
  assert.equal(stableNeoWorkerRunnerPath(capture, () => false), capture);
  assert.equal(stableNeoWorkerRunnerPath(installed, () => true), installed);
});
