/**
 * N63-E-8: with several embedding identities the embedding and reranker steps
 * count their budget from their own start. Before, queue wait, prelude and
 * vector search were subtracted, so a second identity and the reranker
 * dropped out of almost every live recall.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runMergedNamespaceRecall } from '../engine/recall/namespace-recall.js';
import { identityId } from '../lib/providers/embedding-identity.js';
import { createRecallPhaseTimer } from '../lib/recall-phase-timer.js';
import { makeRow, mockTable } from './helpers/golden-recall-harness.js';

const a = { provider: 'fake', model: 'a', revision: 'r1', dimension: 2, normalization: 'l2', prefixScheme: 'query/passage', instruction: '', dtype: 'float32' };
const b = { ...a, model: 'b', dimension: 3 };
const HARD = 12_000;
const later = (value, ms = 20) => new Promise(resolve => setTimeout(() => resolve(value), ms));
const timerAt = (elapsed, softBudgetMs = 6_000) => createRecallPhaseTimer({ softBudgetMs, hardTimeoutMs: HARD, startedAt: Date.now() - elapsed });
const ids = result => result.memories.map(item => item.entry.id);
const reversed = async (_query, docs) => docs.map((_, index) => ({ index: docs.length - 1 - index, relevance_score: 1 - index / 10 }));

function recall(timer, extra = {}, embedB = () => later([0.1, 0.1, 0.1]), onSearch = () => {}) {
  const providers = new Map([
    [identityId(a), { embedQuery: async () => [0.1, 0.1] }],
    [identityId(b), { embedQuery: (_text, options) => embedB(options) }],
  ]);
  const routes = [a, b].map((identity, i) => {
    const table = mockTable([makeRow({ id: `row-${i}`, text: `fact ${i}`, agentId: 'test' })]);
    const search = table.vectorSearch;
    table.vectorSearch = vector => { onSearch(); return search(vector); };
    return { namespace: `n${i}`, sourceKind: 'private', db: { identity, table } };
  });
  return runMergedNamespaceRecall(routes, {
    query: 'fact', agentId: 'test', identityProviders: providers, embeddings: providers.get(identityId(a)),
    canonicalEnabled: false, associativeEnabled: false, queryRefinerEnabled: false, dedupEnabled: false,
    minScore: 0, topN: 10, adaptiveBudget: { enabled: false }, logger: { info() {}, warn() {}, debug() {} }, ...extra,
  }, null, timer);
}

/** Delays of all timers set during the test; the budgets are read from them. */
function recordDelays(t) {
  const delays = [];
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => { delays.push(ms); return original(fn, ms, ...rest); });
  return delays;
}

test('N63-E-8 a second identity answers after a long prelude', async () => {
  const result = await recall(timerAt(1_200));
  assert.deepEqual(ids(result).sort(), ['row-0', 'row-1']);
  assert.equal(result.degraded, undefined);
});

test('N63-E-8 the reranker still orders the union after a slow vector search', async () => {
  const plain = ids(await recall(timerAt(2_900)));
  const result = await recall(timerAt(2_900), { rerankerTimeoutMs: 5_000, reranker: { rerank: async (...args) => later(await reversed(...args)) } });
  assert.deepEqual(ids(result), plain.toReversed());
  assert.equal(result.degraded, undefined);
});

test('N63-E-8 budgets: 400 ms for the embeddings, at most 600 ms for the reranker', async t => {
  const delays = recordDelays(t);
  const reranker = { rerank: reversed };
  await recall(timerAt(2_900), { rerankerTimeoutMs: 5_000, reranker });
  assert.ok(delays.includes(400), String(delays));
  assert.ok(delays.includes(600), String(delays));
  delays.length = 0;
  await recall(timerAt(2_900), { identityBudgetMs: 150, rerankerTimeoutMs: 250, reranker });
  assert.ok(delays.includes(150) && delays.includes(250), String(delays));
  assert.ok(!delays.includes(400) && !delays.includes(600), String(delays));
});

test('N63-E-8 the embedding step leaves time for the search and keeps the identities that answered', async () => {
  let reason;
  const hung = ({ signal }) => new Promise(() => { signal.addEventListener('abort', () => { reason = signal.reason; }); });
  // 100 ms are left before the reserve; the caller's own deadline must not be what ends the step.
  const caller = new AbortController();
  const result = await recall(timerAt(HARD - 2_100, 60_000), { signal: caller.signal }, hung);
  assert.deepEqual(ids(result), ['row-0']);
  assert.equal(reason.code, 'EMBEDDING_TIMEOUT');
  assert.equal(result.degraded.reason, 'embedding-unavailable');
});

test('N63-E-8 embedDeadlineAt and the recall deadline shorten the embedding budget', async t => {
  const delays = recordDelays(t);
  const hung = () => new Promise(() => {});
  await recall(timerAt(1_200), { embedDeadlineAt: Date.now() + 90 }, hung);
  assert.ok(delays.some(ms => ms > 0 && ms <= 90) && !delays.includes(400), String(delays));
  delays.length = 0;
  await recall(timerAt(HARD - 2_100, 60_000), {}, hung);
  assert.ok(delays.some(ms => ms > 0 && ms <= 100) && !delays.includes(400), String(delays));
});

for (const [name, elapsed, soft] of [['the soft budget is spent', 6_500, 6_000], ['the recall deadline is close', HARD - 1_500, 60_000]]) {
  test(`N63-E-8 no reranker call when ${name}; the fused order is returned`, async () => {
    let now = 0;
    let calls = 0;
    const base = timerAt(0, soft);
    // The time passes during the search, after both identities have answered.
    const timer = { ...base, elapsedMs: () => now, remainingMs: () => HARD - 2_000 - now, isSoftBudgetExceeded: () => now > soft };
    const result = await recall(timer, {
      rerankerTimeoutMs: 5_000, rerankerFallbackOnError: false, reranker: { rerank: async (...args) => { calls++; return reversed(...args); } },
    }, undefined, () => { now = elapsed; });
    assert.equal(calls, 0);
    assert.deepEqual(ids(result), ['row-0', 'row-1']);
    assert.equal(result.degraded.reason, 'reranker-unavailable');
  });
}

test('N63-E-8 a cancelled recall ends both steps at once, also with providers that ignore the signal', async () => {
  const settled = async (start) => {
    const caller = new AbortController();
    const seen = [];
    const started = Promise.withResolvers();
    let outcome = null;
    const run = start(caller.signal, signal => { seen.push(signal); started.resolve(); })
      .then(() => { outcome = 'done'; }, error => { outcome = error; });
    await started.promise;
    caller.abort(new Error('recall over'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(outcome?.message, 'recall over');
    assert.ok(seen[0].aborted);
    await run;
  };
  await settled((signal, note) => recall(timerAt(0), { signal }, options => { note(options.signal); return new Promise(() => {}); }));
  await settled((signal, note) => recall(timerAt(0), {
    signal, rerankerTimeoutMs: 5_000, reranker: { rerank: (_query, _docs, _n, options) => { note(options.signal); return new Promise(() => {}); } },
  }));
});

test('N63-E-8 remainingMs keeps the safety margin before the hard timeout', () => {
  const left = timerAt(1_000).remainingMs();
  assert.ok(left <= HARD - 2_000 - 1_000 && left > 0, String(left));
  assert.ok(timerAt(HARD - 1_000).remainingMs() < 0);
});
