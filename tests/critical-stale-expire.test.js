import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { autoAcceptStale, countStaleCriticals, expireStaleCriticals } from "../lib/jobs/auto-accept-stale-criticals.js";
import { isPendingCriticalReview } from "../lib/critical-review.js";
import { isRecallEntryLive } from "../lib/recall-pipeline.js";

const DAY_MS = 24 * 3600000;

test("an unanswered critical card lapses to a plain note after 24 hours, never to an accept", async () => {
  const writes = [];
  const before = Date.now();
  const db = {
    async findUnconfirmedCritical(agent, { olderThan }) {
      assert.equal(agent, "main");
      assert.ok(olderThan <= before - DAY_MS + 1000);
      return [{ id: "a", type: "gesundheit", text: "private text" }, { id: "b", type: "person" }];
    },
    async markCriticalRejected(...args) { writes.push(["reject", ...args]); return { ok: true }; },
    async markConfirmed(...args) { writes.push(["accept", ...args]); },
  };
  const result = await expireStaleCriticals(db, "main");
  assert.equal(result.expired, 2);
  assert.equal(result.pending, 0);
  assert.equal(result.errors, 0);
  assert.doesNotMatch(JSON.stringify(result), /private text/);
  // Bound to the current critical type, so a later human decision is not overwritten.
  assert.deepEqual(writes, [["reject", "main", "a", "gesundheit"], ["reject", "main", "b", "person"]]);
});

test("a card decided or edited in the meantime is skipped, a failed write is reported", async () => {
  const warnings = [];
  const db = {
    findUnconfirmedCritical: async () => [{ id: "a", type: "person" }, { id: "b", type: "person" }, { id: "c", type: "person" }],
    async markCriticalRejected(_agent, id) {
      if (id === "a") return { ok: false, error: "not_pending" };
      if (id === "b") throw new Error("busy");
      return { ok: true };
    },
  };
  const result = await expireStaleCriticals(db, "main", { logger: { warn: (m) => warnings.push(m) } });
  assert.equal(result.expired, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.errors, 1);
  assert.equal(result.pending, 1);
  assert.equal(warnings.length, 1);
});

test("before the 24 hours a pending card stays out of recall, after the lapse it is a recallable note", () => {
  const pending = { id: "a", type: "gesundheit", confirmed: 0, status: "active", text: "x" };
  assert.equal(isPendingCriticalReview(pending), true);
  assert.equal(isRecallEntryLive(pending), false);
  const lapsed = { ...pending, type: "note", confirmed: 1 };
  assert.equal(isPendingCriticalReview(lapsed), false);
  assert.equal(isRecallEntryLive(lapsed), true);
});

test("the daily auto-accept-stale job runs the expiry", () => {
  const source = readFileSync(fileURLToPath(new URL("../engine/jobs/internal-job-bodies.js", import.meta.url)), "utf8");
  const body = source.slice(source.indexOf('subKey === "auto-accept-stale"'));
  assert.match(body.slice(0, 600), /await expireStaleCriticals\(/);
});

test("the count-only helpers never write", async () => {
  const writes = [];
  const db = {
    findUnconfirmedCritical: async () => [{ id: "a", type: "person" }],
    async markCriticalRejected(...args) { writes.push(args); },
    async markConfirmed(...args) { writes.push(args); },
  };
  assert.equal((await countStaleCriticals(db, "main")).pending, 1);
  assert.equal((await autoAcceptStale(db, "main")).autoAccepted, 0);
  assert.deepEqual(writes, []);
});

test("the stale job handles an empty queue, a scan error and a missing adapter", async () => {
  assert.equal((await expireStaleCriticals({ findUnconfirmedCritical: async () => [] }, "main")).expired, 0);
  assert.equal((await expireStaleCriticals({ findUnconfirmedCritical: async () => { throw new Error("busy"); } }, "main")).errors, 1);
  assert.equal((await expireStaleCriticals({}, "main")).expired, 0);
  const noWrite = await expireStaleCriticals({ findUnconfirmedCritical: async () => [{ id: "a", type: "person" }] }, "main");
  assert.equal(noWrite.expired, 0);
  assert.equal(noWrite.pending, 1);
});
