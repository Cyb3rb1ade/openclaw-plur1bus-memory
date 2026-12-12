/**
 * lib/local-inference/queue.js: admission control per endpoint.
 *
 * Classes: `interactive` (recall, recall filter) before `capture` before `background` (re-embedding,
 * Neo sidecar). At most `limit` requests run per key; at most MAX_QUEUE wait, after that `busy`.
 * `tryAcquire` never waits (the recall filter must never queue behind capture work). Every waiting
 * entry has a deadline and an AbortSignal; an aborted or expired entry leaves the queue at once.
 * A timer exists only while an entry waits.
 */

/** Longest waiting line per key. */
export const MAX_QUEUE = 64;
/** The request classes, most urgent first. */
export const REQUEST_CLASSES = Object.freeze(["interactive", "capture", "background"]);

const RANK = { interactive: 0, capture: 1, background: 2 };

/**
 * Create a queue.
 * @param {{maxQueue?: number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout}} [options]
 * @returns {{acquire: (key: string, options: {cls?: string, limit: number, budgetMs?: number, signal?: AbortSignal}) =>
 *   Promise<{ok: true, release: () => void}|{ok: false, code: "busy"|"timeout"|"aborted"}>,
 *   tryAcquire: (key: string, options: {limit: number}) => (() => void)|null,
 *   stats: (key: string) => {inflight: number, waiting: {interactive: number, capture: number, background: number}},
 *   clear: () => void}}
 */
export function createRequestQueue({ maxQueue = MAX_QUEUE, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const lanes = new Map();

  function lane(key) {
    let entry = lanes.get(key);
    if (!entry) {
      entry = { inflight: 0, waiting: [], seq: 0 };
      lanes.set(key, entry);
    }
    return entry;
  }

  function tidy(key, entry) {
    if (entry.inflight === 0 && entry.waiting.length === 0) lanes.delete(key);
  }

  function makeRelease(key, entry) {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      entry.inflight -= 1;
      dispatch(key, entry);
      tidy(key, entry);
    };
  }

  function dispatch(key, entry) {
    while (entry.waiting.length > 0) {
      const limit = entry.waiting[0].limit;
      if (entry.inflight >= limit) return;
      entry.waiting.sort((a, b) => a.rank - b.rank || a.seq - b.seq);
      const next = entry.waiting.shift();
      cleanup(next);
      entry.inflight += 1;
      next.resolve({ ok: true, release: makeRelease(key, entry) });
    }
  }

  function cleanup(waiter) {
    if (waiter.timer) clearTimer(waiter.timer);
    waiter.signal?.removeEventListener("abort", waiter.onAbort);
  }

  return {
    acquire(key, { cls = "interactive", limit = 1, budgetMs, signal } = {}) {
      if (signal?.aborted) return Promise.resolve({ ok: false, code: "aborted" });
      const entry = lane(key);
      const rank = RANK[cls] ?? RANK.background;
      if (entry.inflight < limit && entry.waiting.length === 0) {
        entry.inflight += 1;
        return Promise.resolve({ ok: true, release: makeRelease(key, entry) });
      }
      if (entry.waiting.length >= maxQueue) {
        tidy(key, entry);
        return Promise.resolve({ ok: false, code: "busy" });
      }
      return new Promise((resolve) => {
        const waiter = { rank, seq: entry.seq++, limit, signal, resolve, timer: null, onAbort: null };
        const leave = (code) => {
          const at = entry.waiting.indexOf(waiter);
          if (at >= 0) entry.waiting.splice(at, 1);
          cleanup(waiter);
          tidy(key, entry);
          resolve({ ok: false, code });
        };
        waiter.onAbort = () => leave("aborted");
        signal?.addEventListener("abort", waiter.onAbort, { once: true });
        if (Number.isFinite(budgetMs)) {
          waiter.timer = setTimer(() => leave("timeout"), Math.max(0, budgetMs));
          waiter.timer?.unref?.();
        }
        entry.waiting.push(waiter);
      });
    },
    tryAcquire(key, { limit = 1 } = {}) {
      const entry = lane(key);
      if (entry.inflight >= limit) {
        tidy(key, entry);
        return null;
      }
      entry.inflight += 1;
      return makeRelease(key, entry);
    },
    stats(key) {
      const entry = lanes.get(key);
      const waiting = { interactive: 0, capture: 0, background: 0 };
      for (const waiter of entry?.waiting ?? []) waiting[REQUEST_CLASSES[waiter.rank] ?? "background"] += 1;
      return { inflight: entry?.inflight ?? 0, waiting };
    },
    clear() {
      for (const [key, entry] of lanes) {
        for (const waiter of [...entry.waiting]) {
          cleanup(waiter);
          waiter.resolve({ ok: false, code: "aborted" });
        }
        entry.waiting.length = 0;
        // Requests in flight keep their slot until they release it.
        tidy(key, entry);
      }
    },
  };
}
