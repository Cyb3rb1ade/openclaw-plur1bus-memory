import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { isSafeDuplicate, validateMergedTextPreservesFacts } from "../lib/memory-merge-safety.js";
import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";

const logger = { info() {}, warn() {} };
const id = "11111111-1111-4111-8111-111111111111";

for (const upgraded of [false, true]) for (const committed of [true, false]) test(
  "N37-2-1/2 manual consolidation shares receipts and checks the source agent, committed=" + committed + ", upgraded=" + upgraded, async () => {
  const root = makeTempDir("journals-");
  const memoryCtx = resolveMemoryRequestContext({ workspaceDir: root, agentId: "b", channel: "telegram",
    accountId: "default", userId: "alice", chatKind: "private" });
  const workspaceKey = memoryCtx.userPrincipal;
  const row = { id, memoryStrength: .5, retrievalCount: 4, agentId: "a", scope: "user", ownerUserId: workspaceKey };
  if (upgraded) row.retrievalOperationId = null;
  const db = {
    init: async () => {}, writeKey: key => root + ":" + key,
    getById: async () => ({ ...row }), async update(key, patch) { Object.assign(row, patch); },
  };
  const store = agent => createNeoStore(root, agent);
  const receipts = createNeoStore(join(root, "receipts"), "alice");
  const opts = agentId => ({ agentId, workspaceKey, receipts, logger });
  const add = (agentId, timestamp) => store(agentId).appendRetrievalLedger([{ agentId, workspaceKey, timestamp, selectedIds: [id] }]);
  add("a", 100);
  add("b", 100);
  const original = store("a");
  let writes = 0;
  const interrupted = { ...original, updateRunState(fn) {
    if (++writes === 2) throw new Error("checkpoint failed");
    return original.updateRunState(fn);
  } };
  if (committed) await assert.rejects(processRetrievalLedger(db, interrupted, opts("a")), /checkpoint failed/);
  else assert.equal((await processRetrievalLedger({ ...db, update: async () => { throw new Error("unavailable"); } }, interrupted, opts("a"))).failed, 1);
  const done = new Error("user partition complete");
  const checked = [];
  const run = createInternalJobBodies({
    host: { logger }, cfg: {}, pool: { withDb: async () => ({}) },
    sharedMemoryPool: { async withUserDb(ctx, fn) { await fn(db); throw done; } },
    userReceipts: owner => { assert.equal(owner, workspaceKey); return receipts; },
    createOwnerBoundNeoStore: p => store(p.scope === "user" ? p.agentId : p.scope),
    createPartitionScopedDb(raw, partition, ctx) {
      return { ...raw, async getById(key) {
        checked.push(partition.agentId);
        assert.equal(ctx, memoryCtx);
        assert.equal(partition.agentId, row.agentId);
        assert.equal(partition.ownerUserId, row.ownerUserId);
        return raw.getById(key);
      } };
    },
  });
  await assert.rejects(run("consolidate-daily", { input: { commandCtx: { agentId: "b" }, memoryCtx } }), error => error === done);
  assert.deepEqual(checked, ["a"]);
  assert.equal(row.retrievalCount, committed ? 6 : 5);
  assert.equal((await processRetrievalLedger(db, store("b"), opts("b"))).updated, 0);
  add("a", 200);
  assert.equal((await processRetrievalLedger(db, store("a"), opts("a"))).watermark, 200);
  assert.equal(row.retrievalCount, 7);
  if (upgraded) assert.ok(row.retrievalOperationId);
  assert.deepEqual(receipts.readRunStateStrict(), {});
});

test("N37-2-3 conjunctions preserve alternatives and their neighbors", () => {
  const both = "approval requires design and finance";
  const either = "approval requires design or finance";
  for (const [a, b] of [[both, either], [either, both]]) {
    assert.equal(isSafeDuplicate(a, b), false);
    assert.equal(validateMergedTextPreservesFacts(a, a, b), false);
    assert.equal(isSafeDuplicate(a, "the " + a), true);
  }
  assert.equal(isSafeDuplicate("red and green or blue", "red or green and blue"), false);
});
