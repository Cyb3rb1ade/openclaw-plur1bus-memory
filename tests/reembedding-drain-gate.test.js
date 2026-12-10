import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";

import { createNeoStore, resetEmbeddingDrainCheckpoints } from "../lib/neo-arch.js";
import { setNeoVectorSpace } from "../lib/neo-vector-space.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const OLD_SPACE = "embedding:v1:sha256:" + "a".repeat(64);
const NEW_SPACE = "embedding:v1:sha256:" + "b".repeat(64);

function setup() {
  const root = makeTempDir("drain-gate-");
  const store = createNeoStore(root, "ws");
  mkdirSync(store.paths.workspaceDir, { recursive: true });
  const target = { id: "mem_1", statement: "Der Server steht im Keller", workspaceKey: "ws", agentId: "a" };
  appendFileSync(store.paths.candidates, JSON.stringify(target) + "\n");
  appendFileSync(store.paths.embeddings, JSON.stringify({
    id: "embq_1", targetId: "mem_1", targetType: "memory", workspaceKey: "ws", agentId: "a",
    impact: "low", status: "pending", queuedAt: new Date().toISOString(),
  }) + "\n");
  return { root, store };
}

describe("embedding drain at the re-embedding maintenance gate (7.27.0)", () => {
  afterEach(() => { resetEmbeddingDrainCheckpoints(); });

  it("without a migration behaves as before: processes and writes the vector", async () => {
    const { store } = setup();
    const result = await store.drainEmbeddingQueue({ embedder: async () => [1, 2, 3], dimensions: 3 });
    assert.equal(result.processed, 1);
    assert.equal(result.vectorSpaceHold, undefined);
    assert.equal(store.vectorIds().has("mem_1"), true);
  });

  it("holds while the sidecar space differs and keeps the entry open", async () => {
    const { root, store } = setup();
    setNeoVectorSpace(root, OLD_SPACE);
    store.markVectorSpace({ space: NEW_SPACE });
    let calls = 0;
    const embedder = async () => { calls++; return [1, 2, 3]; };
    const held = await store.drainEmbeddingQueue({ embedder, dimensions: 3 });
    assert.equal(held.vectorSpaceHold, true);
    assert.equal(held.processed, 0);
    assert.equal(calls, 0);
    assert.doesNotMatch(readFileSync(store.paths.embeddings, "utf8"), /"status":"done"/);
    // engine replaced: the new space is registered, the entry is drained now
    setNeoVectorSpace(root, NEW_SPACE);
    const after = await store.drainEmbeddingQueue({ embedder, dimensions: 3 });
    assert.equal(after.processed, 1);
    assert.equal(store.vectorIds().has("mem_1"), true);
    setNeoVectorSpace(root, null);
  });

  it("writes nothing when the space changes while the embedder runs", async () => {
    const { root, store } = setup();
    setNeoVectorSpace(root, OLD_SPACE);
    const embedder = async () => { store.markVectorSpace({ space: NEW_SPACE }); return [1, 2, 3]; };
    const result = await store.drainEmbeddingQueue({ embedder, dimensions: 3 });
    assert.equal(result.vectorSpaceHold, true);
    assert.equal(result.processed, 0);
    assert.doesNotMatch(readFileSync(store.paths.embeddings, "utf8"), /"status":"done"/);
    assert.doesNotMatch(readFileSync(store.paths.candidates, "utf8"), /embeddingStatus/);
    setNeoVectorSpace(root, NEW_SPACE);
    const after = await store.drainEmbeddingQueue({ embedder: async () => [1, 2, 3], dimensions: 3 });
    assert.equal(after.processed, 1);
    setNeoVectorSpace(root, null);
  });
});
