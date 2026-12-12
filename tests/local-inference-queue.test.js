import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequestQueue, MAX_QUEUE, REQUEST_CLASSES } from "../lib/local-inference/queue.js";

const tick = () => new Promise(resolve => setImmediate(resolve));

test("limit per key; waiting entries run when a slot frees", async () => {
  const q = createRequestQueue();
  const a = await q.acquire("k", { limit: 2 });
  const b = await q.acquire("k", { limit: 2 });
  assert.equal(a.ok && b.ok, true);
  let third = null;
  q.acquire("k", { limit: 2 }).then(r => { third = r; });
  await tick();
  assert.equal(third, null);
  assert.deepEqual(q.stats("k"), { inflight: 2, waiting: { interactive: 1, capture: 0, background: 0 } });
  a.release();
  await tick();
  assert.equal(third.ok, true);
  assert.equal(q.stats("k").inflight, 2);
  third.release(); b.release();
  assert.deepEqual(q.stats("k"), { inflight: 0, waiting: { interactive: 0, capture: 0, background: 0 } });
});

test("classes run strictly by rank when slots free one at a time", async () => {
  const q = createRequestQueue();
  const first = await q.acquire("k", { limit: 1 });
  const order = [];
  const holders = [];
  const enqueue = (name, cls) => q.acquire("k", { limit: 1, cls }).then((r) => { order.push(name); holders.push(r); });
  enqueue("bg1", "background"); enqueue("cap1", "capture"); enqueue("bg2", "background"); enqueue("int1", "interactive"); enqueue("int2", "interactive");
  await tick();
  first.release();
  for (let i = 0; i < 5; i += 1) { await tick(); holders[i].release(); }
  await tick();
  assert.deepEqual(order, ["int1", "int2", "cap1", "bg1", "bg2"]);
});

test("tryAcquire never waits and returns null when full", async () => {
  const q = createRequestQueue();
  const release = q.tryAcquire("k", { limit: 1 });
  assert.equal(typeof release, "function");
  assert.equal(q.tryAcquire("k", { limit: 1 }), null);
  release();
  release();
  assert.equal(q.stats("k").inflight, 0, "release is idempotent");
  assert.equal(typeof q.tryAcquire("k", { limit: 1 }), "function");
});

test("at most MAX_QUEUE wait, then busy", async () => {
  assert.equal(MAX_QUEUE, 64);
  const q = createRequestQueue({ maxQueue: 3 });
  const held = await q.acquire("k", { limit: 1 });
  const waiting = [1, 2, 3].map(() => q.acquire("k", { limit: 1 }));
  assert.deepEqual(await q.acquire("k", { limit: 1 }), { ok: false, code: "busy" });
  assert.equal(q.stats("k").waiting.interactive, 3);
  held.release();
  for (const job of waiting) { const r = await job; r.release(); }
  assert.equal(q.stats("k").inflight, 0);
});

test("an aborted entry leaves the queue at once; so does an expired one", async () => {
  const timers = [];
  const q = createRequestQueue({ setTimer: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; }, clearTimer: (t) => { t.cleared = true; } });
  const held = await q.acquire("k", { limit: 1 });
  const controller = new AbortController();
  const aborted = q.acquire("k", { limit: 1, signal: controller.signal, budgetMs: 500 });
  const expiring = q.acquire("k", { limit: 1, budgetMs: 100 });
  assert.equal(q.stats("k").waiting.interactive, 2);
  controller.abort();
  assert.deepEqual(await aborted, { ok: false, code: "aborted" });
  assert.equal(q.stats("k").waiting.interactive, 1);
  assert.equal(timers[0].cleared, true, "the aborted entry's timer is cleared");
  timers[1].fn();
  assert.deepEqual(await expiring, { ok: false, code: "timeout" });
  assert.equal(q.stats("k").waiting.interactive, 0);
  held.release();
  assert.deepEqual(await q.acquire("k", { limit: 1, signal: AbortSignal.abort() }), { ok: false, code: "aborted" });
});

test("no timer exists unless an entry waits with a budget", async () => {
  let created = 0;
  const q = createRequestQueue({ setTimer: (fn, ms) => { created += 1; return setTimeout(fn, ms); } });
  const a = await q.acquire("k", { limit: 1, budgetMs: 1000 });
  q.tryAcquire("other", { limit: 1 })();
  assert.equal(created, 0);
  const waiter = q.acquire("k", { limit: 1, budgetMs: 1000 });
  assert.equal(created, 1);
  a.release();
  (await waiter).release();
});

test("clear releases every waiting caller and keeps running requests", async () => {
  const q = createRequestQueue();
  const held = await q.acquire("k", { limit: 1 });
  const waiting = q.acquire("k", { limit: 1 });
  q.clear();
  assert.deepEqual(await waiting, { ok: false, code: "aborted" });
  assert.equal(q.stats("k").inflight, 1);
  held.release();
});
