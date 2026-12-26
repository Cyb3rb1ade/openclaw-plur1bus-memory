import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { it } from "node:test";
import { MemoryDB } from "../engine/store/memory-db.js";
import { safeUpdate } from "../lib/safe-update.js";
import { executeCompactionMergeAction, runMemoryCompaction } from "../lib/jobs/memory-compaction.js";
import { strengthenMemory } from "../lib/dreaming/light-dream.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const SOURCE = "msg-" + "a".repeat(64);
const OTHER_SOURCE = "msg-" + "b".repeat(64);
const TEXT_HASH = "c".repeat(64);

async function fixture(t) {
  const dir = makeTempDir("plur1bus-source-versions-");
  const db = new MemoryDB(join(dir, "agent-a"), 2);
  t.after(() => db.shutdown());
  const id = randomUUID();
  const row = {
    id, text: "The export uses 48 rows.", summary: "48 rows", vector: [1, 0], category: "fact",
    importance: 0.5, createdAt: Date.now(), scope: "agent-private", agentId: "agent-a",
    storedBy: "agent-a", sourceMessageRole: "user", sourceMessageId: SOURCE, sourceTextHash: TEXT_HASH,
  };
  await db.store(row);
  return { dir, db, id, row };
}

it("keeps original message evidence on the superseded row and through metadata updates", async (t) => {
  const { db, id } = await fixture(t);
  await safeUpdate(db, id, { category: "decision" }, {});
  assert.equal((await db.getById(id)).sourceMessageId, SOURCE);
  const res = await safeUpdate(db, id, { text: "The export now uses 60 rows.", vector: [1, 0] },
    { updateSource: "user_correction", updateEvidence: "Revised export configuration." });
  const original = await db.getById(id);
  const revision = await db.getById(res.newId);
  assert.equal(original.sourceMessageId, SOURCE);
  assert.equal(original.supersededBy, res.newId);
  assert.equal(revision.previousVersion, id);
  assert.equal(revision.sourceMessageId, "");
  assert.deepEqual([original.sourceTextHash, revision.sourceTextHash], [TEXT_HASH, ""]);
});

it("a source ID alone cannot create a correction or change its chain", async (t) => {
  const { db, id } = await fixture(t);
  const res = await safeUpdate(db, id, { sourceMessageId: OTHER_SOURCE }, {});
  assert.equal(res.newId, id);
  assert.equal(await db.table.countRows(), 1);
  assert.equal((await db.getById(id)).sourceMessageId, SOURCE);
});

it("a direct patch cannot retarget a capture, and a changed summary drops its message reference", async (t) => {
  const { db, id, row } = await fixture(t);
  await db.update(id, { text: row.text, sourceMessageId: OTHER_SOURCE, importance: 0.6 });
  assert.equal((await db.getById(id)).sourceMessageId, SOURCE);
  await db.update(id, { summary: "Changed interpretation", sourceMessageId: SOURCE });
  assert.equal((await db.getById(id)).sourceMessageId, "");
});

it("compaction retains distinct observations with the same words", async (t) => {
  const { db, row, id, dir } = await fixture(t);
  const otherId = randomUUID();
  await db.store({ ...row, id: otherId, sourceMessageId: OTHER_SOURCE });
  const result = await runMemoryCompaction(db, { agentId: "agent-a", lookbackDays: 30, dryRun: false, autoApply: true,
    workspaceDir: dir, logger: { info() {}, warn() {} } });
  assert.equal(result.deleted, 0);
  assert.equal((await db.getById(id)).status, "active");
  assert.equal((await db.getById(otherId)).status, "active");
});

it("compaction can still archive exact duplicate cards for a single original message", async (t) => {
  const { db, row, dir } = await fixture(t);
  await db.store({ ...row, id: randomUUID(), createdAt: row.createdAt + 1 });
  const result = await runMemoryCompaction(db, { agentId: "agent-a", dryRun: false, autoApply: true,
    workspaceDir: dir, logger: { info() {}, warn() {} } });
  assert.equal(result.deleted, 1);
  const rows = await db.table.query().toArray();
  assert.deepEqual(rows.map(r => r.status).sort(), ["active", "archived"]);
  assert.ok(rows.every(r => r.sourceMessageId === SOURCE));
});

it("a compaction synthesis archives its originals and carries only their card lineage", async (t) => {
  const { db, row, id, dir } = await fixture(t);
  const otherId = randomUUID();
  await db.store({ ...row, id: otherId, text: "The export runs nightly.", sourceMessageId: OTHER_SOURCE });
  const sources = new Map([[id, await db.getById(id)], [otherId, await db.getById(otherId)]]);
  const out = await executeCompactionMergeAction(db.table,
    { id, targetId: otherId, mergedText: "The export uses 48 rows. The export runs nightly." },
    sources, {}, dir, null, { baseDbPath: dir, agentId: "agent-a" });
  assert.equal(out.added, true);
  const rows = await db.table.query().toArray();
  const merged = rows.find(r => r.id !== id && r.id !== otherId);
  assert.equal(merged.sourceMessageId, "");
  assert.equal(merged.sourceTextHash, "");
  assert.deepEqual(JSON.parse(merged.mergedFrom), [id, otherId]);
  assert.equal((await db.getById(id)).sourceMessageId, SOURCE);
  assert.equal((await db.getById(otherId)).sourceMessageId, OTHER_SOURCE);
});

it("strengthening a captured row keeps its message", async (t) => {
  const { db, id } = await fixture(t);
  assert.equal(await strengthenMemory(db, id), true);
  const row = await db.getById(id);
  assert.equal(Number(row.replayCount), 1);
  assert.equal(row.sourceMessageId, SOURCE);
});
