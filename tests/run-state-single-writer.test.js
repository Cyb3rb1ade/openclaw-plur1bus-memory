// run-state.json of a Neo store has one write path and one lock, for the
// store's own writers and for the jobs that keep their state there.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runConsolidation } from "../lib/jobs/daily-consolidation.js";
import { runSkillMiner } from "../lib/jobs/skill-miner.js";
import { recordJobRun } from "../lib/job-rate-limit.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { tryAcquireOwnedLock } from "../lib/registry-lock.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "agent-a";
const makeStore = () => createNeoStore(makeTempDir(), "team", { hookAgentId: agentId });

test("job state and Neo state written at the same time both survive", async () => {
  const store = makeStore();
  for (let round = 0; round < 10; round += 1) {
    let open = true;
    const recorded = recordJobRun(`job-${round}`, agentId, "team", store.paths.runs, store).finally(() => { open = false; });
    const keys = [];
    do {
      const key = `neo-${round}-${keys.length}`;
      keys.push(key);
      store.updateRunState(state => ({ ...state, [key]: true }));
      await new Promise(resolve => setImmediate(resolve));
    } while (open);
    await recorded;
    const state = store.readRunState();
    assert.deepEqual(keys.filter(key => !state[key]), []);
    assert.equal(state.jobRateLimits[`job-${round}:${agentId}:team`].runCount, 1);
  }
});

/** Holds the lock file of the other write path: a job that uses it fails. */
async function withForeignLock(store, run) {
  const lock = tryAcquireOwnedLock(store.paths.runs + ".lock");
  assert.ok(lock);
  try { return await run(); } finally { lock.release(); }
}

test("the daily consolidation of a private partition writes through its Neo store", async () => {
  const store = makeStore();
  store.updateRunState(state => state);
  const db = { async purgeExpired() { return 0; } };
  await withForeignLock(store, () => runConsolidation(db, agentId, { neoStore: store, workspaceDir: makeTempDir(), workspaceKey: "team", aclPartition: { agentId, scope: "agent-private" } }));
  assert.equal(store.readRunState().jobRateLimits[`daily-consolidation:${agentId}:team`].runCount, 1);
});

test("the skill miner of a private partition writes through its Neo store", async () => {
  const store = makeStore();
  store.updateRunState(state => ({ ...state, skillMinerScan: {} }));
  const query = { where() { return this; }, select() { return this; }, limit() { return this; }, offset() { return this; }, async toArray() { return []; } };
  const db = { async init() {}, table: { query: () => query } };
  const report = await withForeignLock(store, () => runSkillMiner(db, agentId, { neoStore: store, workspaceDir: store.paths.workspaceDir, workspaceKey: "team" }));
  assert.equal(report.scanComplete, true);
  assert.equal(store.readRunState().jobRateLimits[`skill-miner:${agentId}:team`].runCount, 1);
});
