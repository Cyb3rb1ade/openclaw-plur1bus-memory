import { describe, it } from "node:test";
import assert from "node:assert";
import { runMemoryCompaction } from "../lib/jobs/memory-compaction.js";

describe("memory-compaction timeout", () => {
  it("returns timeout reason when loadCompactionCandidates hangs", async () => {
    let releaseQuery;
    let querySettled = false;
    const db = {
      table: {
        query: () => ({
          limit: () => ({
            toArray: () => new Promise((resolve) => {
              releaseQuery = () => { querySettled = true; resolve([]); };
            }),
          }),
        }),
      },
    };

    const runPromise = runMemoryCompaction(db, {
      policy: { maxMemoryCount: 100 },
      timeoutMs: 30,
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(querySettled, false);
    releaseQuery();
    const result = await runPromise;

    assert.strictEqual(querySettled, true);
    assert.strictEqual(result.note, "timeout");
    assert.strictEqual(result.timeoutMs, 30);
    assert.strictEqual(result.compacted, 0);
  });

  it("completes normally with fast empty table", async () => {
    const db = {
      table: {
        query: () => ({
          limit: () => ({
            toArray: async () => [],
          }),
        }),
      },
    };

    const result = await runMemoryCompaction(db, {
      timeoutMs: 1000,
    });

    assert.strictEqual(result.note, "too_few_candidates");
    assert.strictEqual(result.compacted, 0);
  });
});
