import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTempDir } from "./helpers/temp-dir.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { processRetrievalLedger, applyDailyDecayBatch } from "../lib/jobs/memory-dynamics-maintenance.js";
import { recordFeedback } from "../lib/feedback-log.js";
import { isSafeDuplicate, validateMergedTextPreservesFacts } from "../lib/memory-merge-safety.js";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const agentId = "main";
function fixture() {
  const root = makeTempDir("feedback-");
  const rows = new Map([id, other].map(key => [key, { id: key, retrievalCount: 4, memoryStrength: 0.4 }]));
  const db = {
    writeKey: key => root + key,
    getById: async key => ({ ...rows.get(key) }),
    update: async (key, patch) => Object.assign(rows.get(key), patch),
  };
  const store = createNeoStore(root, agentId);
  store.appendRetrievalLedger([{ agentId, timestamp: 100, selectedIds: [id] }]);
  const rate = feedback => recordFeedback(root, "question", id, feedback, {}, {
    agentId, dbPool: { getDb: () => db }, applyDynamics: true, privateRetrievalStore: () => store,
  });
  return { rows, db, store, rate };
}

for (const committed of [true, false]) test("N38-2-1 feedback preserves private ledger outcome committed=" + committed, async () => {
  const { rows, db, store, rate } = fixture();
  let writes = 0;
  const interrupted = { ...store, updateRunState(fn) {
    if (++writes === 2) throw new Error("checkpoint failed");
    return store.updateRunState(fn);
  } };
  if (committed) await assert.rejects(processRetrievalLedger(db, interrupted, { agentId }), /checkpoint failed/);
  else await processRetrievalLedger({ ...db, update: async () => { throw new Error("failed"); } }, interrupted, { agentId });
  await rate("positive");
  assert.equal(rows.get(id).retrievalCount, committed ? 6 : 5);
  store.appendRetrievalLedger([{ agentId, timestamp: 200, selectedIds: [other] }]);
  assert.equal((await processRetrievalLedger(db, store, { agentId })).watermark, 200);
  assert.equal(rows.get(id).retrievalCount, 6);
  assert.equal(rows.get(other).retrievalCount, 5);
});

for (const feedback of ["positive", "negative"]) test("N38-2-2 feedback reads under the same row lock " + feedback, async () => {
  const { rows, db, store, rate } = fixture();
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const ledger = processRetrievalLedger({ ...db, async update(key, patch) {
    entered.resolve();
    await gate.promise;
    return db.update(key, patch);
  } }, store, { agentId });
  await entered.promise;
  const rated = rate(feedback);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows.get(id).retrievalCount, 4);
  assert.equal(rows.get(id).memoryStrength, 0.4);
  gate.resolve();
  await Promise.all([ledger, rated]);
  assert.equal(rows.get(id).retrievalCount, feedback === "positive" ? 6 : 5);
  if (feedback === "negative") assert.notEqual(rows.get(id).memoryStrength, 0.4 * 0.8);
});

test("N38-2-4 a change of tense is meaningful while articles remain optional", () => {
  for (const [past, present, article] of [
    ["Mara war Projektleiterin", "Mara ist Projektleiterin", "Mara ist die Projektleiterin"],
    ["Mara was project lead", "Mara is project lead", "Mara is the project lead"],
  ]) {
    assert.equal(isSafeDuplicate(past, present), false);
    assert.equal(isSafeDuplicate(present, past), false);
    assert.equal(isSafeDuplicate(present, article), true);
    assert.equal(validateMergedTextPreservesFacts(past, present, present), false);
    assert.equal(validateMergedTextPreservesFacts(present, past, past), false);
  }
});

test("N38-2-6 batch decay skips rows already newer than its snapshot time", async () => {
  const rows = [{ id, lastDynamicsAt: 200 }, { id: other, lastStrengthenedAt: 300 }];
  const db = { table: {
    query: () => ({ where: () => ({ toArray: async () => rows }) }),
    update: async () => assert.fail("newer rows must not be changed"),
  } };
  for (const dryRun of [true, false]) assert.equal((await applyDailyDecayBatch(db, { now: 100, dryRun })).decayed, 0);
});
