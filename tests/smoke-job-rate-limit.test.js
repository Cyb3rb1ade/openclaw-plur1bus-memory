import { describe, it } from "node:test";
import assert from "node:assert";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkJobRateLimit, recordJobRun } from "../lib/job-rate-limit.js";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("job-rate-limit", () => {
  function makeStatePath() {
    const dir = makeTempDir("plur1bus-rate-");
    return join(dir, "run-state.json");
  }

  it("allows first run", () => {
    const statePath = makeStatePath();
    const result = checkJobRateLimit("daily-consolidation", "agent-1", "ws-1", 86400000, statePath);
    assert.strictEqual(result.allowed, true);
    assert.strictEqual(result.lastRunAt, 0);
  });

  it("blocks second run before interval expires", async () => {
    const statePath = makeStatePath();
    const intervalMs = 100000;
    await recordJobRun("daily-consolidation", "agent-1", "ws-1", statePath);
    const result = checkJobRateLimit("daily-consolidation", "agent-1", "ws-1", intervalMs, statePath);
    assert.strictEqual(result.allowed, false);
    assert.ok(result.remainingMs > 0);
  });

  it("allows run after interval expires", async () => {
    const statePath = makeStatePath();
    const intervalMs = 50;
    await recordJobRun("daily-consolidation", "agent-1", "ws-1", statePath);
    await new Promise((r) => setTimeout(r, 80));
    const result = checkJobRateLimit("daily-consolidation", "agent-1", "ws-1", intervalMs, statePath);
    assert.strictEqual(result.allowed, true);
  });

  it("isolates different job keys", async () => {
    const statePath = makeStatePath();
    await recordJobRun("daily-consolidation", "agent-1", "ws-1", statePath);
    const result = checkJobRateLimit("rem-dream", "agent-1", "ws-1", 86400000, statePath);
    assert.strictEqual(result.allowed, true);
  });

  it("isolates different agents", async () => {
    const statePath = makeStatePath();
    await recordJobRun("daily-consolidation", "agent-1", "ws-1", statePath);
    const result = checkJobRateLimit("daily-consolidation", "agent-2", "ws-1", 86400000, statePath);
    assert.strictEqual(result.allowed, true);
  });

  it("isolates different workspaces", async () => {
    const statePath = makeStatePath();
    await recordJobRun("daily-consolidation", "agent-1", "ws-1", statePath);
    const result = checkJobRateLimit("daily-consolidation", "agent-1", "ws-2", 86400000, statePath);
    assert.strictEqual(result.allowed, true);
  });

  it("read-only check does not modify state", async () => {
    const statePath = makeStatePath();
    await recordJobRun("daily-consolidation", "agent-1", "ws-1", statePath);
    const before = JSON.parse(readFileSync(statePath, "utf8"));
    checkJobRateLimit("daily-consolidation", "agent-1", "ws-1", 86400000, statePath);
    const after = JSON.parse(readFileSync(statePath, "utf8"));
    assert.deepStrictEqual(before, after);
  });

  it("handles missing state file gracefully", () => {
    const statePath = join(tmpdir(), `nonexistent-${Date.now()}.json`);
    const result = checkJobRateLimit("daily-consolidation", "agent-1", "ws-1", 86400000, statePath);
    assert.strictEqual(result.allowed, true);
    assert.strictEqual(result.lastRunAt, 0);
  });

  it("handles corrupted state file gracefully", () => {
    const statePath = makeStatePath();
    writeFileSync(statePath, "not json", "utf8");
    const result = checkJobRateLimit("daily-consolidation", "agent-1", "ws-1", 86400000, statePath);
    assert.strictEqual(result.allowed, true);
    assert.strictEqual(result.lastRunAt, 0);
  });

  it("increments runCount on repeated runs", async () => {
    const statePath = makeStatePath();
    await recordJobRun("daily-consolidation", "agent-1", "ws-1", statePath);
    await recordJobRun("daily-consolidation", "agent-1", "ws-1", statePath);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const key = "daily-consolidation:agent-1:ws-1";
    assert.strictEqual(state.jobRateLimits[key].runCount, 2);
  });
});

it("O-11: a job never replaces malformed state", async () => {
  const path = join(makeTempDir("bad-job-"), "run-state.json");
  for (const raw of ["{", "null", "[]", '{"jobRateLimits":false}']) {
    writeFileSync(path, raw);
    await assert.rejects(recordJobRun("daily", "a", "ws", path));
    assert.equal(readFileSync(path, "utf8"), raw);
  }
});

it("V2-16: a stale async snapshot cannot erase a promotion", async () => {
  const { atomicJsonUpdate } = await import("../lib/atomic-json.js");
  const { recordActivity } = await import("../lib/session-time.js");
  const { recordKnowledgePromotion } = await import("../lib/jobs/schicht15-tracker.js");
  const dir = makeTempDir("job-race-");
  const path = join(dir, "run-state.json");
  let promotion;
  await atomicJsonUpdate(path, async state => {
    await Promise.resolve();
    promotion = recordKnowledgePromotion(dir, "ws", "a", "id", "hash");
    return state;
  });
  await promotion;
  await Promise.all([recordActivity("a", "ws", dir, { state: {} }), recordJobRun("daily", "a", "ws", path)]);
  const state = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(state.promotedKnowledge["schicht15:ws:a"].ids, ["id"]);
  assert.ok(state.sessionTime.ws.a && state.jobRateLimits["daily:a:ws"]);
});
