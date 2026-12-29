import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { isSafeDuplicate, validateMergedTextPreservesFacts } from "../lib/memory-merge-safety.js";
import { appendConflictLog } from "../engine/commands/command-helpers.js";
import { runConflictResolver } from "../lib/jobs/conflict-resolver.js";
import { findResolvableConflict } from "../lib/jobs/apply-conflict-resolution.js";
import { createLlmResultCache } from "../lib/llm-result-cache.js";

const agentId = "main", id = "11111111-1111-4111-8111-111111111111";
const logger = { info() {}, warn() {} };

for (const committed of [true, false]) test("N35-2-1 recover after another agent moves the shared count, committed=" + committed, async () => {
  const root = makeTempDir("journals-");
  const row = { id, memoryStrength: .5, retrievalCount: 4 };
  const db = {
    writeKey: key => root + ":" + key,
    getById: async () => ({ ...row }),
    async update(key, patch) { Object.assign(row, patch); },
  };
  const store = agent => createNeoStore(root, agent);
  const receipts = () => createNeoStore(join(root, "receipts"), "alice");
  const opts = agentId => ({ agentId, receipts: receipts(), logger });
  const add = (agentId, timestamp) => store(agentId).appendRetrievalLedger([{ agentId, timestamp, selectedIds: [id] }]);
  add("a", 100);
  add("b", 100);
  const original = store("a");
  let writes = 0;
  const interrupted = { ...original, updateRunState(fn) {
    if (++writes === 2) throw new Error("checkpoint failed");
    return original.updateRunState(fn);
  } };
  const firstDb = committed ? db : { ...db, update: async () => { throw new Error("unavailable"); } };
  if (committed) await assert.rejects(processRetrievalLedger(firstDb, interrupted, opts("a")), /checkpoint failed/);
  else assert.equal((await processRetrievalLedger(firstDb, interrupted, opts("a"))).failed, 1);
  assert.equal(row.retrievalCount, committed ? 5 : 4);
  await processRetrievalLedger(db, store("b"), opts("b"));
  add("a", 200);
  assert.equal((await processRetrievalLedger(db, store("a"), opts("a"))).watermark, 200);
  assert.equal(row.retrievalCount, 7);
  assert.deepEqual(receipts().readRunStateStrict(), {});
  assert.equal((await processRetrievalLedger(db, store("a"), opts("a"))).updated, 0);
});

test("N35-2-3 URLs and code paths are part of the stored claim", () => {
  for (const [a, b] of [["https://example.org/team/archiv", "https://example.org/team-archiv"],
    ["https://example.org/Team", "https://example.org/team"], ["`/srv/team/archiv`", "`/srv/team-archiv`"]]) {
    const first = "Exportziel " + a, second = "Exportziel " + b;
    assert.equal(isSafeDuplicate(first, second), false);
    assert.equal(validateMergedTextPreservesFacts(first, second, first), false);
    assert.equal(isSafeDuplicate(first, first + "."), true);
  }
});

test("N35-2-4/5 invalid decisions bypass cache and cannot recommend applying percentages", async () => {
  const workspaceDir = makeTempDir("conflicts-");
  appendConflictLog(workspaceDir, { timestamp: new Date(1).toISOString(), existingMemoryId: id,
    existingText: "A", newText: "B", schemaVersion: 2 });
  const cache = createLlmResultCache({ ttlMs: 3 * 86400000 });
  const answers = ["{}", '{"resolution":"keep_b","confidence":65}', '{"resolution":"keep_b","confidence":0.95}'];
  const run = () => runConflictResolver({ workspaceDir, agentId, llmCfg: { model: "test" }, logger,
    callLlm: async (messages, cfg) => {
      const request = { ...cfg.resultCacheContext, messages, model: "test", jsonMode: true };
      const result = await cache.getOrCompute(request, async () => ({ text: answers.shift() }));
      return result.text;
    } });
  try {
    assert.equal((await run()).errors, 1);
    assert.equal((await run()).errors, 1);
    assert.equal(findResolvableConflict(workspaceDir, id), null);
    assert.equal((await run()).resolved, 1);
    assert.equal(findResolvableConflict(workspaceDir, id).confidence, .95);
    assert.equal(answers.length, 0);
  } finally { await cache.close(); }
});

test("N35-2-5 invalid historical scores cannot trigger a new approval", () => {
  const workspaceDir = makeTempDir("confidence-");
  const dir = join(workspaceDir, ".adaptive-learning");
  mkdirSync(dir);
  for (const confidence of [65, -1, "0.95", null, .65]) {
    writeFileSync(join(dir, "conflict-resolved.jsonl"), JSON.stringify({
      original: { existingMemoryId: id }, resolution: "keep_b", recommendation: "apply_via_safe_reconsolidation", confidence,
    }) + "\n");
    assert.equal(findResolvableConflict(workspaceDir, id), null);
  }
});
