// The embedder runs without the workspace lock. Changes other writers make in
// the meantime must survive the drain.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { createNeoStore, latestById, transitionRecordStatus } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const makeStore = () => createNeoStore(makeTempDir(), "main");
const candidate = (id, statement = `The planning meeting is on day ${id}`) => ({
  id, workspaceKey: "main", agentId: "main", statement, category: "fact", status: "candidate",
  embeddingStatus: "pending", createdAt: new Date(Date.UTC(2027, 0, 1)).toISOString(), sourceTurnIds: ["t"],
});
const latest = store => new Map(latestById(store.maintenance.readCandidates(100)).map(row => [row.id, row]));
const queueOf = store => new Map(readFileSync(store.paths.embeddings, "utf8").trim().split("\n").map(line => JSON.parse(line)).map(row => [row.targetId, row]));

/** Drain one candidate while `during` changes the store. */
async function drainWhile(store, during) {
  store.appendCandidates([candidate("c1")]);
  store.appendEmbeddingQueue([candidate("c1")]);
  let calls = 0;
  const texts = [];
  const embedder = async text => {
    texts.push(text);
    if (calls++ === 0) during(latest(store).get("c1"));
    return [1, 0, 0];
  };
  return { first: await store.drainEmbeddingQueue({ impact: "all", embedder }), again: () => store.drainEmbeddingQueue({ impact: "all", embedder }), texts };
}

for (const [status, embeddingStatus] of [["demoted", "fresh"], ["pruned", "excluded"]]) {
  test(`a record ${status} during the drain keeps that status`, async () => {
    const store = makeStore();
    const { first } = await drainWhile(store, row => store.appendCandidateRevisions([transitionRecordStatus(row, status)]));
    assert.equal(first.processed, 1);
    const row = latest(store).get("c1");
    assert.deepEqual([row.status, row.embeddingStatus, row.embeddingStore], [status, embeddingStatus, "sidecar"]);
    assert.equal(queueOf(store).get("c1").status, "done");
  });
}

test("a status change survives a journal rewritten during the drain", async () => {
  const store = makeStore();
  await drainWhile(store, row => writeFileSync(store.paths.candidates, JSON.stringify({ ...transitionRecordStatus(row, "demoted"), note: 1 }) + "\n"));
  assert.equal(latest(store).get("c1").status, "demoted");
});

test("a record tombstoned during the drain gets neither a revision nor a vector", async () => {
  const store = makeStore();
  const { first } = await drainWhile(store, row => store.appendCandidateRevisions([transitionRecordStatus(row, "tombstoned")]));
  assert.deepEqual([first.processed, first.skipped], [0, 1]);
  assert.equal(latest(store).get("c1").embeddingStatus, "tombstoned");
  assert.equal(store.readVector("c1"), undefined);
  assert.deepEqual([queueOf(store).get("c1").status, queueOf(store).get("c1").reason], ["skipped", "target_tombstoned"]);
});

test("a record reworded during the drain is embedded again with its new text", async () => {
  const store = makeStore();
  const { first, again, texts } = await drainWhile(store, row => store.appendCandidateRevisions([{ ...row, statement: "The planning meeting moved to Friday", updatedAt: new Date().toISOString() }]));
  assert.deepEqual([first.processed, first.pending], [0, 1]);
  assert.equal(latest(store).get("c1").statement, "The planning meeting moved to Friday");
  assert.equal((await again()).processed, 1);
  assert.equal(texts.at(-1), "The planning meeting moved to Friday");
  assert.equal(latest(store).get("c1").embeddingStatus, "fresh");
});

test("an entry queued during the drain is processed by the next one", async () => {
  const store = makeStore();
  const { first, again } = await drainWhile(store, () => {
    store.appendCandidates([candidate("c2")]);
    store.appendEmbeddingQueue([candidate("c2")]);
  });
  assert.deepEqual([first.processed, first.pending], [1, 1]);
  assert.equal((await again()).processed, 1);
  assert.equal(latest(store).get("c2").embeddingStatus, "fresh");
  assert.equal((await again()).unchanged, true);
});
