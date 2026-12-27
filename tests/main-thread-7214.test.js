// 7.21.4: less synchronous work per agent_end on the main thread — the Neo
// embedding drain skips an unchanged queue and reads only appended lines,
// the graph dedupe uses an incremental existence index.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs, { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import { createNeoStore, EMBEDDING_DEFERRED_RETRY_MS, readJsonlRange, resetEmbeddingDrainCheckpoints } from "../lib/neo-arch.js";
import { graphEdgeDedupeKeys, graphEdgeExistenceIndex, resetGraphEdgeIndexes } from "../lib/graph-edge-index.js";
import { readBoundGraph } from "../lib/memory-graph.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const candidate = (id) => ({ id, workspaceKey: "ws", agentId: "agent-a", statement: `statement ${id}`, sourceTurnIds: [`turn-${id}`], status: "active", embeddingStatus: "pending", origin: { scope: "agent_private", trustLevel: "user_asserted" } });

function countingEmbedder(vector = [1, 0]) {
  const calls = [];
  return { calls, embed: async (text) => { calls.push(text); return vector; } };
}

afterEach(() => {
  resetEmbeddingDrainCheckpoints();
  resetGraphEdgeIndexes();
});

describe("7.21.4 embedding drain checkpoint", () => {
  it("skips an unchanged queue and reads only appended lines", async () => {
    const store = createNeoStore(makeTempDir("plur1bus-7214-drain-"), "ws");
    store.appendCandidates([candidate("a"), candidate("b")]);
    store.appendEmbeddingQueue([candidate("a"), candidate("b")]);
    const first = countingEmbedder();
    const drained = await store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder: first.embed });
    assert.equal(drained.processed, 2);

    const second = countingEmbedder();
    const unchanged = await store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder: second.embed });
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.processed, 0);
    assert.equal(second.calls.length, 0);

    store.appendCandidates([candidate("c")]);
    store.appendEmbeddingQueue([candidate("c")]);
    const third = countingEmbedder();
    const appended = await store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder: third.embed });
    assert.equal(appended.processed, 1);
    assert.deepEqual(third.calls, ["statement c"]);
    assert.equal(store.maintenance.readCandidates(10).filter((c) => c.id === "c").at(-1)?.embeddingStatus, "fresh");
  });

  it("retries an embedder failure only after the retry interval, a missing embedder at once", async () => {
    const store = createNeoStore(makeTempDir("plur1bus-7214-deferred-"), "ws");
    store.appendCandidates([candidate("d")]);
    store.appendEmbeddingQueue([candidate("d")]);
    const noEmbedder = await store.drainEmbeddingQueue({ impact: "low", dimensions: 2 });
    assert.equal(noEmbedder.processed, 0);
    const failing = await store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder: async () => { throw new Error("down"); } });
    assert.equal(failing.deferred, 1, "embedder_unavailable is retried as soon as an embedder is given");

    const working = countingEmbedder();
    const soon = await store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder: working.embed });
    assert.equal(soon.unchanged, true);
    assert.equal(working.calls.length, 0);

    const later = await store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder: working.embed, now: Date.now() + EMBEDDING_DEFERRED_RETRY_MS + 1_000 });
    assert.equal(later.processed, 1);
  });

  /** A store with `ids` queued and a drain at a given minute, with an embedder that fails for the texts in `failing`. */
  function drainAt(ids, failing) {
    const store = createNeoStore(makeTempDir("plur1bus-n57c7-"), "ws");
    store.appendCandidates(ids.map(candidate));
    store.appendEmbeddingQueue(ids.map(candidate));
    const start = Date.now();
    const calls = [];
    const embedder = async (text) => { calls.push(text); if (failing.has(text)) throw new Error("rejected"); return [1, 0]; };
    const drain = (minute, options = {}) => store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder, now: start + minute * 60_000, ...options });
    const lines = () => readFileSync(store.paths.embeddings, "utf8").split("\n").filter(Boolean).length;
    return { store, calls, drain, lines };
  }

  it("N57-C-7: an entry that always fails is tried at growing intervals, also while new entries arrive, and is never lost", async () => {
    const failing = new Set(["statement bad"]);
    const { store, calls, drain, lines } = drainAt(["bad", "ok"], failing);
    await drain(0);
    const before = lines();
    const DAY = 24 * 60;
    for (let minute = 5; minute <= 10 * DAY; minute += 5) {
      if (minute % DAY === 0) { store.appendCandidates([candidate(`n${minute}`)]); store.appendEmbeddingQueue([candidate(`n${minute}`)]); }
      await drain(minute);
    }
    const tries = calls.filter((text) => text === "statement bad").length;
    assert.ok(tries >= 100 && tries <= 130, `tried ${tries} times in ten days`);
    assert.equal(lines() - before, (tries - 1) + 2 * 10, "one line per try, two per new entry");
    failing.clear();
    await drain(11 * DAY + 5);
    assert.equal(store.maintenance.readCandidates(50).filter((c) => c.id === "bad").at(-1)?.embeddingStatus, "fresh");
  });

  it("N57-C-7: after a long outage the entries wait two hours at most", async () => {
    const failing = new Set(["statement a", "statement b"]);
    const { drain } = drainAt(["a", "b"], failing);
    for (let minute = 0; minute <= 720; minute += 5) await drain(minute);
    failing.clear();
    let processed = 0;
    for (let minute = 725; minute <= 845; minute += 5) processed += (await drain(minute)).processed;
    assert.equal(processed, 2);
  });

  it("N57-C-7: more than 200 open entries, and a drain that ran out of time, keep the checkpoint", async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `e${i}`);
    const failing = new Set(ids.map((id) => `statement ${id}`));
    const { store, calls, drain } = drainAt(ids, failing);
    await drain(0);
    assert.equal(calls.length, 250);
    assert.equal((await drain(1)).unchanged, true);
    store.appendCandidates([candidate("fresh")]);
    store.appendEmbeddingQueue([candidate("fresh")]);
    assert.equal((await drain(2)).processed, 1);
    assert.equal(calls.length, 251, "only the new entry is embedded");

    const stopped = await drain(11, { signal: AbortSignal.abort() });
    assert.equal(stopped.stoppedEarly, true);
    failing.clear();
    assert.equal((await drain(12, { maxItems: 100 })).processed, 100);
    assert.equal((await drain(13, { maxItems: 500 })).processed, 150, "nothing is lost");
  });

  it("reads a rewritten queue in full", async () => {
    const store = createNeoStore(makeTempDir("plur1bus-7214-rewrite-"), "ws");
    store.appendCandidates([candidate("e"), candidate("f")]);
    store.appendEmbeddingQueue([candidate("e")]);
    await store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder: async () => [1, 0] });
    // A rewrite with a new inode (like retention) that adds an open entry.
    const queuePath = store.paths.embeddings;
    const fresh = `${queuePath}.new`;
    writeFileSync(fresh, readFileSync(queuePath, "utf8"));
    store.appendEmbeddingQueue([candidate("f")]);
    appendFileSync(fresh, readFileSync(queuePath, "utf8").split("\n").filter(Boolean).slice(-1).join("\n") + "\n");
    renameSync(fresh, queuePath);
    const embedder = countingEmbedder();
    const drained = await store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder: embedder.embed });
    assert.equal(drained.processed, 1);
    assert.deepEqual(embedder.calls, ["statement f"]);
  });

  it("reads the candidate journal in full only for a target that is not among the last lines", async (t) => {
    const store = createNeoStore(makeTempDir("plur1bus-n59-tail-"), "ws");
    store.appendCandidates(Array.from({ length: 700 }, (_, i) => candidate(`m${i}`)));
    store.appendCandidates([{ ...candidate("m5"), statement: "statement m5 revised" }]);
    let fullReads = 0;
    const original = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (path, ...rest) => {
      if (path === store.paths.candidates) fullReads += 1;
      return original(path, ...rest);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const embedded = async (...ids) => {
      store.appendEmbeddingQueue(ids.map(candidate));
      fullReads = 0;
      const embedder = countingEmbedder();
      await store.drainEmbeddingQueue({ impact: "low", dimensions: 2, embedder: embedder.embed });
      return embedder.calls;
    };
    assert.deepEqual(await embedded("m698", "m5"), ["statement m698", "statement m5 revised"]);
    assert.equal(fullReads, 0);
    assert.deepEqual(await embedded("m699", "m1"), ["statement m699", "statement m1"]);
    assert.equal(fullReads, 1);
    const fresh = store.maintenance.readCandidates(2000).filter((c) => c.embeddingStatus === "fresh");
    assert.deepEqual(fresh.map((c) => c.id).sort(), ["m1", "m5", "m698", "m699"]);
    assert.equal(fresh.find((c) => c.id === "m5").statement, "statement m5 revised");
  });

  it("readJsonlRange stops at the last complete line", () => {
    const path = join(makeTempDir("plur1bus-7214-range-"), "q.jsonl");
    writeFileSync(path, '{"a":1}\n{"b":2}\n{"c":');
    const size = readFileSync(path).length;
    const { records, nextOffset } = readJsonlRange(path, 0, size);
    assert.deepEqual(records, [{ a: 1 }, { b: 2 }]);
    assert.equal(nextOffset, 16);
  });
});

const owner = { schemaVersion: 1, scope: "agent-private", agentId: "agent-a", workspaceIdentity: "workspace:v1:ws", ownerUserId: "" };
const bound = (source, target, type = "semantic", directed = false) => ({ source, target, type, directed, strength: 0.7, ownershipStatus: "bound", sourceOwnership: owner, targetOwnership: owner, ownership: { source: owner, target: owner } });

function adjacencyHas(adjacency, source, target, type) {
  return Boolean(adjacency.get(source)?.find((e) => e.target === target && e.type === type));
}

describe("7.21.4 graph edge existence index", () => {
  it("matches readBoundGraph's adjacency, window included", () => {
    const store = createNeoStore(makeTempDir("plur1bus-7214-graph-"), "ws");
    const edges = [
      bound("m1", "m2"),
      bound("m2", "m3", "entity", true),
      { source: "m4", target: "m5", type: "semantic", strength: 0.9 }, // unbound
      bound("m6", "m7", "episode"),
      bound("m8", "m9"),
    ];
    store.appendGraphEdges(edges);
    for (const limit of [10_000, 3]) {
      resetGraphEdgeIndexes();
      const index = graphEdgeExistenceIndex(store, limit);
      const { adjacency } = readBoundGraph(store.readGraphEdges(limit, { agentId: "agent-a", workspaceAliases: { paths: [], aliases: [] } }));
      if (limit === 10_000) assert.ok(index.has("m1", "m2", "semantic"), "fixture edges are bound");
      const ids = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9"];
      for (const a of ids) for (const b of ids) for (const t of ["semantic", "entity", "episode"]) {
        assert.equal(index.has(a, b, t), adjacencyHas(adjacency, a, b, t), `limit=${limit} ${a}->${b} ${t}`);
      }
    }
  });

  it("sees appended edges and rebuilds after a rewrite", () => {
    const store = createNeoStore(makeTempDir("plur1bus-7214-graph-append-"), "ws");
    store.appendGraphEdges([bound("x1", "x2")]);
    assert.equal(graphEdgeExistenceIndex(store).has("x2", "x1", "semantic"), true);
    store.appendGraphEdges([bound("x3", "x4", "entity", true)]);
    const index = graphEdgeExistenceIndex(store);
    assert.equal(index.has("x3", "x4", "entity"), true);
    assert.equal(index.has("x4", "x3", "entity"), false, "directed edge only one way");
    writeFileSync(`${store.paths.graph}.new`, `${JSON.stringify(bound("y1", "y2"))}\n`);
    renameSync(`${store.paths.graph}.new`, store.paths.graph);
    const rebuilt = graphEdgeExistenceIndex(store);
    assert.equal(rebuilt.has("x1", "x2", "semantic"), false);
    assert.equal(rebuilt.has("y1", "y2", "semantic"), true);
  });

  it("only bound edges produce keys", () => {
    assert.deepEqual(graphEdgeDedupeKeys({ source: "a", target: "b", type: "semantic" }), []);
    assert.equal(graphEdgeDedupeKeys(bound("a", "b")).length, 2);
    assert.equal(graphEdgeDedupeKeys(bound("a", "b", "semantic", true)).length, 1);
  });
});
