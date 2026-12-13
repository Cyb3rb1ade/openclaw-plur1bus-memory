import assert from "node:assert/strict";
import { test } from "node:test";
import { autoAcceptStale, countStaleCriticals, expireStaleCriticals } from "../lib/jobs/auto-accept-stale-criticals.js";

test("an unanswered push cannot release a critical card through either legacy job", async () => {
  const writes = [];
  const before = Date.now();
  const db = {
    async findUnconfirmedCritical(agent, { olderThan }) {
      assert.equal(agent, "main");
      assert.ok(olderThan <= before - 24 * 3600000 + 1000);
      return [{ id: "a", text: "private text" }, { id: "b" }];
    },
    async markCriticalRejected(...args) { writes.push(args); },
    async markConfirmed(...args) { writes.push(args); },
  };
  for (const job of [countStaleCriticals, expireStaleCriticals, autoAcceptStale]) {
    const result = await job(db, "main");
    assert.equal(result.pending, 2);
    assert.equal(result.scanned, 2);
    assert.equal(result.expired ?? 0, 0);
    assert.equal(result.autoAccepted ?? 0, 0);
    assert.doesNotMatch(JSON.stringify(result), /private text/);
  }
  assert.deepEqual(writes, []);
});

test("the stale review check handles an empty queue, scan error and missing adapter", async () => {
  assert.equal((await countStaleCriticals({ findUnconfirmedCritical: async () => [] }, "main")).pending, 0);
  assert.equal((await countStaleCriticals({ findUnconfirmedCritical: async () => { throw new Error("busy"); } }, "main")).errors, 1);
  assert.equal((await expireStaleCriticals({}, "main")).expired, 0);
});
