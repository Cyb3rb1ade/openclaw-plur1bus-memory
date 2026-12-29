// N65-E-2, N65-E-3: a LanceDB row carries an Arrow Vector, whose elements cannot be read by index.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { MemoryDB } from "../engine/store/memory-db.js";
import { applyConflictViaSafeUpdate } from "../lib/jobs/apply-conflict-resolution.js";
import { hydrateGraphResults } from "../lib/recall-pipeline.js";
import { cosineSimilarityVec } from "../lib/text-utils.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const near = uuid(1), unrelated = uuid(2), opposite = uuid(3);

async function store(t) {
  const db = new MemoryDB(join(makeTempDir("arrow-n65-"), "agent-a"), 4, quiet);
  t.after(() => db.shutdown());
  await db.init();
  await db.table.add([[near, [1, 0, 0, 0]], [unrelated, [0, 1, 0, 0]], [opposite, [-1, 0, 0, 0]]].map(([id, vector]) => db.normalizeEntryForTable({
    id, vector, text: `Satz ${id}`, summary: `Satz ${id}`, type: "memory", agentId: "agent-a", storedBy: "agent-a", scope: "agent-private", status: "active", createdAt: 1,
  })));
  return db;
}

test("the similarity of a stored vector is a number, and one without a finite result is no match", async (t) => {
  const db = await store(t);
  const { vector } = await db.getById(near);
  assert.equal(vector[0], undefined, "still an Arrow Vector");
  assert.equal(cosineSimilarityVec(vector, [1, 0, 0, 0]), 1);
  assert.equal(cosineSimilarityVec([0, 1, 0, 0], vector), 0);
  for (const broken of [[NaN, 1, 0, 0], [Infinity, 0, 0, 0], [0, 0, 0, 0], [undefined, 0, 0, 0]]) {
    assert.equal(cosineSimilarityVec(broken, vector), 0);
  }
});

test("graph hits from the table are checked against the question", async (t) => {
  const db = await store(t);
  const lines = [];
  const hydrate = (graphConfig) => hydrateGraphResults(db.table, [near, unrelated, opposite].map((id) => ({ entry: { id }, source: "graph", score: 0.5 })),
    { ...quiet, info: (line) => lines.push(line) }, { queryVector: [1, 0, 0, 0], embeddings: {}, aclCtx: { agentId: "agent-a" }, graphConfig });
  assert.deepEqual((await hydrate({})).map(({ entry }) => entry.id), [near]);
  assert.deepEqual(lines, ["recall-pipeline: graph hydration dropped 2 of 3 below relevance 0.25"]);
  assert.equal((await hydrate({ graphHydrationRelevanceThreshold: 0 })).length, 2);
});

test("a confirmed conflict resolution with too much drift stays a review item", async (t) => {
  const db = await store(t);
  const apply = (vector) => applyConflictViaSafeUpdate(db, { existingMemoryId: near, mergedText: "Ein anderer Satz" }, { confirm: true, vector, agentId: "agent-a" });
  assert.deepEqual(await apply([0, 1, 0, 0]), { ok: false, reason: "review_only" });
  assert.equal(await db.table.countRows(), 3);
  assert.equal((await db.getById(near)).status, "active");
  assert.deepEqual(await apply([0.9, 0.1, 0, 0]), { ok: true });
  assert.equal((await db.getById(near)).status, "superseded");
});
