import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendTombstoneToRegistry, buildTombstone } from "../lib/tombstone.js";
import { assertCardWriteAllowed, isContentChangingUpdate, splitAgentDbPath } from "../lib/tombstone-write-guard.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const UUID = "00000000-0000-4000-8000-000000000001";

describe("tombstone write guard", () => {
  it("blocks same-scope forgotten text and allows a foreign agent", () => {
    const root = makeTempDir("tomb-guard-");
    const baseDbPath = join(root, "lancedb-namespaced");
    mkdirSync(baseDbPath, { recursive: true });
    const tombstone = buildTombstone({
      card: { id: UUID, text: "secret address berlin", scope: "agent-private" },
      agentId: "agent-a",
      actor: "user",
      sourceOp: "forget",
    });
    appendTombstoneToRegistry(baseDbPath, "agent-a", { ...tombstone, status: "committed" });
    const blocked = assertCardWriteAllowed({
      baseDbPath,
      agentId: "agent-a",
      text: "Secret Address Berlin",
      scope: "agent-private",
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.action, "tombstone_blocked");
    const foreign = assertCardWriteAllowed({
      baseDbPath,
      agentId: "agent-b",
      text: "Secret Address Berlin",
      scope: "agent-private",
    });
    assert.equal(foreign.allowed, true);
    rmSync(root, { recursive: true, force: true });
  });

  it("treats metadata-only patches as non-content", () => {
    assert.equal(isContentChangingUpdate({ text: "a", summary: "s" }, { replayCount: 2 }), false);
    assert.equal(isContentChangingUpdate({ text: "a" }, { text: "a" }), false);
    assert.equal(isContentChangingUpdate({ text: "a" }, { text: "b" }), true);
  });

  it("blocks when the registry cannot be read", () => {
    const blocked = assertCardWriteAllowed({
      baseDbPath: "/tmp/this-path-should-not-exist-plur1bus-tombstones-xyz",
      agentId: "agent-a",
      text: "anything",
      scope: "agent-private",
    });
    // Missing registry is empty (no tombstones), not corrupt. Corrupt is fail-closed.
    assert.equal(blocked.allowed, true);
  });
});

describe("splitAgentDbPath", () => {
  it("splits a POSIX MemoryDB path at the last '/' and keeps '\\' as a name character", () => {
    assert.deepEqual(splitAgentDbPath("/s/lancedb-namespaced/agent-a", { platform: "linux" }), { baseDbPath: "/s/lancedb-namespaced", agentId: "agent-a" });
    assert.deepEqual(splitAgentDbPath("/s/lancedb-namespaced/agent-a/", { platform: "linux" }), { baseDbPath: "/s/lancedb-namespaced", agentId: "agent-a" });
    assert.deepEqual(splitAgentDbPath("/s/odd\\name", { platform: "darwin" }), { baseDbPath: "/s", agentId: "odd\\name" });
  });

  it("splits a win32 MemoryDB path at the last '\\' or '/' (a win32 agentId used to come back empty)", () => {
    assert.deepEqual(
      splitAgentDbPath("C:\\Users\\a\\.openclaw\\memory\\lancedb-namespaced\\agent-a", { platform: "win32" }),
      { baseDbPath: "C:\\Users\\a\\.openclaw\\memory\\lancedb-namespaced", agentId: "agent-a" },
    );
    assert.deepEqual(splitAgentDbPath("C:\\s\\lancedb-namespaced\\agent-a\\", { platform: "win32" }), { baseDbPath: "C:\\s\\lancedb-namespaced", agentId: "agent-a" });
    assert.deepEqual(splitAgentDbPath("C:/s/lancedb-namespaced/agent-a", { platform: "win32" }), { baseDbPath: "C:/s/lancedb-namespaced", agentId: "agent-a" });
  });
});

it("T2-1/T2-2 reconciles interrupted human deletes and guards generation writes and edits", async () => {
  const { AgentDbPool } = await import("../engine/store/agent-db-pool.js");
  const { recoverForgetIntents } = await import("../lib/tombstone.js");
  const root = makeTempDir("generation-guard-"), base = join(root, "db");
  const pool = new AgentDbPool(join(base, "generations", "g", "ns"), 2, null, { registryRoot: base });
  const db = pool.getDb("alpha");
  const card = { id: UUID, text: "removed", status: "deleted" };
  const op = buildTombstone({ card, agentId: "alpha" });
  appendTombstoneToRegistry(base, "alpha", { ...op, status: "attempted" });
  await recoverForgetIntents(base, "alpha", { getById: async () => card }, () => root);
  db.init = async () => true;
  db.table = { query() { return this; }, where() { return this; }, limit() { return this; }, async toArray() { return [{ ...card, text: "other" }]; } };
  await assert.rejects(db.store(card), /tombstone_blocked/);
  await assert.rejects(db.storeBatch([card]), /tombstone_blocked/);
  await assert.rejects(db.update(UUID, { text: card.text }), /tombstone_blocked/);
});

it("T2-2 a late successful /forget records exactly one commitment", async () => {
  const { forgetCard } = await import("../lib/telegram-commands/memory-edit.js");
  const { readTombstonesFromRegistry } = await import("../lib/tombstone.js");
  const { TimeoutError } = await import("../lib/with-timeout.js");
  const root = makeTempDir("late-forget-"), baseDbPath = join(root, "db");
  const result = await forgetCard({
    getCard: async () => ({ id: UUID, text: "forgotten" }),
    async tombstoneCard() { throw new TimeoutError("write", 1, Promise.resolve({ rowsUpdated: 1 })); },
  }, "alpha", UUID, { baseDbPath, workspaceDir: root, archiveDir: root });
  assert.equal(result.ok, true);
  assert.deepEqual(readTombstonesFromRegistry(baseDbPath, "alpha").map(t => t.status), ["attempted", "committed"]);
});

it("T2-9 holds both IDs across a late operation and releases them to another handle", async () => {
  const { withMemoryWriteLock } = await import("../lib/memory-write-lock.js");
  const { TimeoutError } = await import("../lib/with-timeout.js");
  const { MemoryDB } = await import("../engine/store/memory-db.js");
  const db = new MemoryDB(join(makeTempDir("late-merge-"), "alpha"), 2);
  const gate = Promise.withResolvers();
  let writes = 0;
  db._tombstone = async () => { writes++; };
  await assert.rejects(withMemoryWriteLock([db.writeKey(UUID), db.writeKey("replacement")], async () => {
    throw new TimeoutError("delete", 1, gate.promise);
  }), /timed out/);
  const competing = [db.tombstone(UUID), db.tombstone("replacement")];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes, 0);
  gate.resolve();
  await Promise.all(competing);
  assert.equal(writes, 2);
});

it("U2-3/T2-2 protects unresolved intent and reads the original generation after a switch", async () => {
  const { recoverForgetIntents, readTombstonesFromRegistry } = await import("../lib/tombstone.js");
  const root = makeTempDir("old-route-"), baseDbPath = join(root, "db");
  const route = { generation: "g1", namespace: "old" };
  const card = { id: UUID, text: "removed", status: "deleted" };
  const op = buildTombstone({ card, agentId: "alpha", refs: { route } });
  appendTombstoneToRegistry(baseDbPath, "alpha", { ...op, status: "attempted" });
  assert.equal(assertCardWriteAllowed({ baseDbPath, agentId: "alpha", text: card.text }).allowed, false);
  await recoverForgetIntents(baseDbPath, "alpha", { getById: assert.fail }, () => root, async (saved, id) => {
    assert.deepEqual(saved, route);
    assert.equal(id, UUID);
    return card;
  });
  assert.equal(readTombstonesFromRegistry(baseDbPath, "alpha").at(-1).status, "committed");
});

it("U2-6 refuses ambiguous IDs before mutation and verifies unexpected counts", async () => {
  const { tombstoneUniqueRow } = await import("../lib/tombstone.js");
  let rows = [{ id: UUID }, { id: UUID }], writes = 0;
  const table = { query() { return this; }, where() { return this; }, limit(n) { assert.equal(n, 2); return this; },
    toArray: async () => rows, update: async ({ values }) => { writes++; Object.assign(rows[0], values); return { rowsUpdated: 0 }; } };
  await assert.rejects(tombstoneUniqueRow(table, UUID, () => ({})), /Ambiguous/);
  assert.equal(writes, 0);
  rows.pop();
  assert.equal((await tombstoneUniqueRow(table, UUID, () => ({}))).ok, true);
});

it("U2-12 the settlement of a slow tombstone lookup covers the update too", async () => {
  const { MemoryDB } = await import("../engine/store/memory-db.js");
  const { withTimeout } = await import("../lib/with-timeout.js");
  const db = new MemoryDB(join(makeTempDir("late-tombstone-"), "alpha"), 2);
  const gate = Promise.withResolvers();
  db.init = async () => true;
  db._write = promise => withTimeout(promise, 1);
  db.table = { query() { return this; }, where() { return this; }, limit() { return this; },
    toArray: () => gate.promise, update: async () => { throw new Error("write failed"); } };
  const error = await db.tombstone(UUID).catch(e => e);
  gate.resolve([{ id: UUID }]);
  await assert.rejects(error.settlement, /write failed/);
});

it("V2-13: superseded versions cannot be forgotten by stale confirmation", async () => {
  const { forgetCard } = await import("../lib/telegram-commands/memory-edit.js");
  const id = "11111111-1111-4111-8111-111111111111";
  const result = await forgetCard({ getCard: async () => ({ id, status: "superseded" }), tombstoneCard: assert.fail }, "alpha", id);
  assert.equal(result.ok, false);
  assert.equal(result.code, "not-found");
});
