import assert from "node:assert/strict";
import test from "node:test";
import { measureVisibility, runMemoryIntegrity } from "../bench/memory-integrity.mjs";

test("visibility polls after a single committed write and reports misses separately", async () => {
  const calls = [];
  const delayed = await measureVisibility(
    async () => { calls.push("write"); },
    async () => { calls.push("read"); return calls.length === 3; },
  );
  assert.deepEqual(calls, ["write", "read", "read"]);
  assert.equal(delayed.attempts, 2);
  assert.ok(Number.isFinite(delayed.afterCommitMs));
  assert.equal(delayed.totalMs, delayed.writeMs + delayed.afterCommitMs);

  const missing = await measureVisibility(async () => {}, async () => false, 0);
  assert.equal(missing.attempts, 1);
  assert.equal(missing.afterCommitMs, null);
  assert.equal(missing.totalMs, null);
  await assert.rejects(measureVisibility(async () => {}, async () => { throw new Error("read failed"); }), /read failed/);
});

test("local recall, isolation, review and conflict regression benchmark", async () => {
  const report = await runMemoryIntegrity();
  assert.deepEqual(report.isolation, { probes: 10, leaks: [], missing: [] });
  assert.deepEqual(report.review, { pendingHidden: true, confirmedVisible: true, invalidatedHidden: true });
  assert.deepEqual(report.conflict, {
    activeUsable: true,
    conflictMarked: true,
    conflictBlockedForAutomation: true,
    demotedHidden: true,
  });
  assert.deepEqual(report.quality, {
    n: 12, mrr: 1, recall: { "@1": 1, "@3": 1 }, missed: [], paired: { n: 4, incomplete: [] },
  });
  assert.equal(report.visibility.n, 12);
  assert.deepEqual(report.visibility.missed, []);
  for (const key of ["writeMs", "afterCommitMs", "totalMs"]) {
    const { n, p50, p95 } = report.visibility[key];
    assert.equal(n, 12);
    assert.ok(Number.isFinite(p50) && p50 >= 0 && Number.isFinite(p95) && p95 >= p50);
  }
  assert.equal(report.passed, true);
});
