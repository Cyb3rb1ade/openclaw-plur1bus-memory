import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runConsolidation } from "../lib/jobs/daily-consolidation.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const logger = { info() {}, warn() {}, error() {}, debug() {} };

function run(neoStore) {
  return runConsolidation(null, "main", {
    logger,
    neoStore,
    workspaceDir: makeTempDir("daily-async-prune-"),
    workspaceKey: "main",
    dryRun: true,
  });
}

describe("7.26.0: daily consolidation prunes the Neo store through the async path", () => {
  it("prefers pruneAllAsync, passes dryRun and keeps the report", async () => {
    const calls = [];
    const report = { turns: { removedInjected: 1, removedDup: 0, removedCap: 2 } };
    const neoStore = {
      pruneAll() { calls.push("sync"); return report; },
      async pruneAllAsync(opts) { calls.push(`async:${opts.dryRun}`); return report; },
    };
    const result = await run(neoStore);
    assert.deepEqual(calls, ["async:true"]);
    assert.deepEqual(result.neoPrune, report);
  });

  it("falls back to pruneAll for stores without the async variant", async () => {
    const calls = [];
    const neoStore = { pruneAll() { calls.push("sync"); return {}; } };
    await run(neoStore);
    assert.deepEqual(calls, ["sync"]);
  });
});
