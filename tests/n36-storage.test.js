import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTempDir } from "./helpers/temp-dir.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { processRetrievalLedger, applyDailyDecayToAll, applyDailyDecayBatch } from "../lib/jobs/memory-dynamics-maintenance.js";
import { runConsolidation as runDailyConsolidation } from "../lib/jobs/daily-consolidation.js";
import { isSafeDuplicate, validateMergedTextPreservesFacts } from "../lib/memory-merge-safety.js";

const id = "11111111-1111-4111-8111-111111111111";
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const workspaceKey = "workspace:v1:notes";
const partition = { scope: "workspace", workspaceIdentity: workspaceKey };

for (const committed of [true, false]) test("N36-2-1 daily workspace maintenance reconciles another agent's intent, committed=" + committed, async () => {
  const root = makeTempDir("journals-");
  const row = { id, memoryStrength: .5, retrievalCount: 4, scope: "workspace", workspaceKey };
  const db = {
    writeKey: key => root + ":" + key, getById: async () => ({ ...row }),
    async update(key, patch) { Object.assign(row, patch); },
  };
  const store = createNeoStore(root, workspaceKey);
  const opts = { agentId: "a", sharedWorkspace: true, workspaceKey, logger };
  const add = (agentId, timestamp) => store.appendRetrievalLedger([{ agentId, workspaceKey, timestamp, selectedIds: [id] }]);
  add("a", 100);
  add("b", 100);
  let writes = 0;
  const interrupted = { ...store, updateRunState(fn) {
    if (++writes === 2) throw new Error("checkpoint failed");
    return store.updateRunState(fn);
  } };
  if (committed) await assert.rejects(processRetrievalLedger(db, interrupted, opts), /checkpoint failed/);
  else assert.equal((await processRetrievalLedger({ ...db, update: async () => { throw new Error("unavailable"); } }, interrupted, opts)).failed, 1);
  assert.equal(row.retrievalCount, committed ? 5 : 4);
  await runDailyConsolidation(db, "b", { logger, neoStore: store, workspaceKey, workspaceDir: root,
    aclPartition: { ...partition, agentId: "b" } });
  assert.equal(row.retrievalCount, committed ? 6 : 5);
  add("a", 200);
  assert.equal((await processRetrievalLedger(db, store, opts)).watermark, 200);
  assert.equal(row.retrievalCount, 7);
  assert.equal((await processRetrievalLedger(db, store, opts)).updated, 0);
});

test("N36-2-2 mail address separators are significant but sentence punctuation is not", () => {
  const first = "Empfang anna.meyer@example.org";
  for (const other of ["Empfang anna-meyer@example.org", "Empfang anna.meyer@example-org"]) {
    assert.equal(isSafeDuplicate(first, other), false);
    assert.equal(validateMergedTextPreservesFacts(first, other, first), false);
  }
  assert.equal(isSafeDuplicate(first, first + "."), true);
});

function scan(rows) {
  return { query() { return this; }, limit() { return this; }, where() { return this; }, async toArray() { return rows; } };
}

test("N36-2-4 recheck the current strength, date and eligibility under the row lock", async () => {
  const row = { id, memoryStrength: .5, lastDynamicsAt: Date.now() - 86400000, scope: "workspace", workspaceKey };
  for (const extra of [{}, { lastDynamicsAt: Date.now() + 86400000 }, { type: "person", confirmed: 0 },
    { epistemicStatus: "disputed" }, { workspaceKey: "other" }, { status: "archived" }]) {
    const current = { ...row, memoryStrength: .8, ...extra };
    const changes = [];
    const result = await applyDailyDecayToAll({ table: scan([row]), writeKey: key => "test:" + key,
      getById: async () => current, async update(key, patch) { changes.push(patch); } }, { partition, logger });
    const expected = Object.keys(extra).length ? 0 : 1;
    assert.equal(result.decayed, expected);
    assert.equal(changes.length, expected);
    if (expected) assert.ok(changes[0].memoryStrength > .7);
  }
});

test("N36-2-5 wait for a failed schema read and fall back to per-row checks", async () => {
  const { TimeoutError } = await import("../lib/with-timeout.js");
  const rows = [{}, { type: "person", confirmed: 0 }, { epistemicStatus: "disputed" }].map((fields, i) =>
    ({ ...fields, id: (i + 1) + id.slice(1), memoryStrength: .7, scope: "workspace", workspaceKey }));
  const changes = [];
  let settled = false;
  const table = { ...scan(rows), async update() { changes.push("batch"); }, async schema() {
    if (!settled) throw new TimeoutError("schema", 1, new Promise(resolve => setImmediate(() => { settled = true; resolve(); })));
    return { fields: Object.keys(rows[0]).map(name => ({ name })) };
  } };
  const db = { table, async update(key) { changes.push(key); } };
  await assert.rejects(applyDailyDecayBatch(db, { partition, logger }), TimeoutError);
  assert.equal(settled, true);
  assert.equal((await applyDailyDecayToAll(db, { partition, logger })).decayed, 1);
  assert.deepEqual(changes, [id]);
});
