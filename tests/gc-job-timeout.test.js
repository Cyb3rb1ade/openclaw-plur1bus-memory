import { describe, it } from "node:test";
import assert from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectActiveMemories, runGcJob } from "../lib/jobs/gc-job.js";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("gc-job timeout", () => {
  it("returns timeout reason when scanActive hangs", async () => {
    const dir = makeTempDir("plur1bus-gc-timeout-");
    const agentDir = join(dir, "agent-1");
    mkdirSync(agentDir, { recursive: true });
    // Minimal marker so listAgentIds finds it.
    writeFileSync(join(agentDir, "memories.lance"), "", "utf8");

    let releaseScan;
    let scanSettled = false;
    const dbPool = {
      getDb: () => ({
        scanActive: () => new Promise((resolve) => {
          releaseScan = () => { scanSettled = true; resolve([]); };
        }),
      }),
    };

    const runPromise = runGcJob({
      baseDbPath: dir,
      dbPool,
      policy: { maxMemoryCount: 100 },
      timeoutMs: 30,
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(scanSettled, false);
    releaseScan();
    const result = await runPromise;

    assert.strictEqual(scanSettled, true);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, "timeout");
    assert.strictEqual(result.timeoutMs, 30);
  });

  it("completes normally when scanActive is fast", async () => {
    const dir = makeTempDir("plur1bus-gc-fast-");
    const agentDir = join(dir, "agent-1");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "memories.lance"), "", "utf8");

    const dbPool = {
      getDb: () => ({
        scanActive: async () => [],
      }),
    };

    const result = await runGcJob({
      baseDbPath: dir,
      dbPool,
      policy: { maxMemoryCount: 100 },
      timeoutMs: 1000,
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.reason, undefined);
    assert.strictEqual(result.processed, 1);
  });

  it("prefers scanActiveBatches over full scanActive", async () => {
    let batchScanCalled = false;
    const db = {
      async scanActive() {
        throw new Error("full scan should not be used");
      },
      async *scanActiveBatches(options) {
        batchScanCalled = true;
        assert.strictEqual(options.batchSize, 2);
        yield [
          { id: "1", text: "one" },
          { id: "2", text: "two" },
        ];
      },
    };

    const memories = await collectActiveMemories(db, { batchSize: 2 });

    assert.strictEqual(batchScanCalled, true);
    assert.deepStrictEqual(memories.map((m) => m.id), ["1", "2"]);
  });
});
