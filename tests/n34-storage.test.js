import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTempDir } from "./helpers/temp-dir.js";
import { createNeoStore, latestById } from "../lib/neo-arch.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { createUserLedgerMaintenance, logSelectedRetrievals } from "../engine/recall/namespace-recall.js";
import { applyDailyDecayBatch, processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { hasMeaningfulDifference, isSafeDuplicate, validateMergedTextPreservesFacts } from "../lib/memory-merge-safety.js";
import { liveGraphEpisodeIds, pruneGraphEdges } from "../lib/memory-graph.js";

const agentId = "main", id = "11111111-1111-4111-8111-111111111111";
const logger = { info() {}, warn() {} };

test("N34-2-1 shared cards serialize before the read across agent journals", async () => {
  const root = makeTempDir("journals-");
  const rows = [id, id.replace(/^1/, "2")].map(key => ({ id: key, memoryStrength: .5, retrievalCount: 4 }));
  const db = {
    writeKey: key => root + ":" + key,
    getById: async key => ({ ...rows.find(row => row.id === key) }),
    async update(key, patch) {
      await new Promise(resolve => setImmediate(resolve));
      Object.assign(rows.find(row => row.id === key), patch);
    },
  };
  const run = (agentId, timestamp, selectedIds) => {
    const store = createNeoStore(root, agentId);
    store.appendRetrievalLedger([{ timestamp, selectedIds, agentId }]);
    return processRetrievalLedger(db, store, { agentId, logger });
  };
  const ids = rows.map(r => r.id);
  const runs = await Promise.all([run("a", 200, ids), run("b", 100, [...ids].reverse())]);
  assert.deepEqual(runs.map(r => r.failed), [0, 0]);
  assert.deepEqual(rows.map(r => r.retrievalCount), [6, 6]);
  assert.deepEqual(rows.map(r => r.lastRetrievedAt), [200, 200]);
});

test("N34-2-2 a private-only turn retries a dropped local job, then avoids idle DB opens", async () => {
  const workspaceDir = makeTempDir("deferred-");
  const memoryCtx = resolveMemoryRequestContext({ workspaceDir, agentId });
  const createOwnerBoundNeoStore = p => createNeoStore(workspaceDir, p.key);
  let leases = 0;
  const tasks = [];
  const row = { id, memoryStrength: .5 };
  const db = { init() {}, getById: async () => row, update: async (_, patch) => Object.assign(row, patch) };
  const scheduleUserLedger = createUserLedgerMaintenance({
    runtimeScheduler: { enqueueCapture: (_, meta, fn) => tasks.push(fn) }, detachPostTurnWork: fn => fn,
    workspacePolicyGuard: { automatic: () => ({ allowed: true }) },
    pool: { withWriteDb: (agent, fn) => { leases++; return fn(db); } },
    createPartitionScopedDb: raw => raw, logger,
  });
  const hit = async local => {
    const entry = local ? { id, scope: "workspace" } : { id: id.replace(/^1/, "3") };
    logSelectedRetrievals({ agentId, memoryCtx, createOwnerBoundNeoStore, scheduleUserLedger }, [{ entry }]);
    await new Promise(resolve => setImmediate(resolve));
  };
  await hit(true);
  assert.equal(tasks.length, 1);
  tasks.pop();
  for (let i = 0; i < 3; i++) {
    await hit(false);
    for (const fn of tasks.splice(0)) await fn(new AbortController().signal);
  }
  assert.equal(leases, 1);
  assert.equal(row.retrievalCount, 1);
  await hit(true);
  for (const fn of tasks) await fn(new AbortController().signal);
  assert.equal(row.retrievalCount, 2);
});

test("N34-2-3 dedupe and synthesis retain path separators and case", () => {
  for (const [a, b] of [["/srv/team/archiv", "/srv/team-archiv"], ["./Team/alt", "./team/alt"], ["srv/team/archiv", "srv/team-archiv"],
    ["C:\\team\\alt", "C:\\team-alt"]]) {
    const first = "Exportziel " + a, second = "Exportziel " + b;
    assert.equal(isSafeDuplicate(first, second), false);
    assert.equal(hasMeaningfulDifference(first, second), true);
    assert.equal(validateMergedTextPreservesFacts(first, second, first), false);
    assert.equal(isSafeDuplicate(first, first + "."), true);
  }
});

test("N34-2-5 batch decay uses an uncapped snapshot for guards and updates", async () => {
  const rows = [id, id.replace(/^1/, "2")].map(id => ({ id, memoryStrength: .5, lastDynamicsAt: 1, halfLifeDays: 30 }));
  const table = { query() { return this; }, where() { return this; }, select() { return this; },
    limit() { this.capped = true; return this; }, toArray: async () => table.capped ? rows.slice(0, 1) : rows,
    async update({ where }) { assert.ok(rows.every(row => where.includes(row.id))); return { rowsUpdated: 2 }; },
  };
  assert.equal((await applyDailyDecayBatch({ table }, { dryRun: true })).decayed, 2);
  assert.equal((await applyDailyDecayBatch({ table })).decayed, 2);
});

test("N34-2-6 revisions in the last 100000 rows do not hide an older episode", () => {
  const rows = [{ id: "old" }, ...Array(100000).fill({ id: "new" })];
  const store = { readEpisodes: limit => latestById(rows.slice(-limit)) };
  const edges = [{ source: id, target: "episode-old", type: "episode" }, { source: id, target: "episode-gone", type: "episode" }];
  const episodeIds = liveGraphEpisodeIds(store, {}, edges);
  assert.deepEqual(pruneGraphEdges(edges, { liveMemoryIds: new Set([id]), episodeIds }).kept, [edges[0]]);
});
