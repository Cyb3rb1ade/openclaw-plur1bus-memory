import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { describe, it } from "node:test";

import { storeSharedMemory } from "../lib/shared-memory.js";
import { CRITICAL_TYPES } from "../lib/acl-middleware.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { applyRetroactiveInterference } from "../lib/retroactive-interference.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { runConsolidation } from "../lib/jobs/daily-consolidation.js";
import { runMemoryCompaction, executeCompactionMergeAction } from "../lib/jobs/memory-compaction.js";
import { runGcJob } from "../lib/jobs/gc-job.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { runWikiCommand } from "../lib/wiki-command.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("N20-2 storage guards and TimeoutError.settlement drains", () => {
  it("N20-2-1: storeSharedMemory blocks all six German CRITICAL_TYPES when allowSensitiveShare is false", async () => {
    const fakeDb = { init: async () => {}, table: { schema: async () => ({ fields: [] }) }, vectorDim: 3 };
    const ctx = { workspaceIdentity: "workspace:v1:ws-a", userPrincipal: "user:v1:u-a" };
    for (const type of CRITICAL_TYPES) {
      await assert.rejects(
        () => storeSharedMemory(fakeDb, {
          id: "11111111-1111-4111-8111-111111111111",
          text: "Sensitive fact",
          category: "fact",
          type,
          importance: 0.6,
          memoryClass: "standard",
          neverForget: 0,
        }, ctx, { targetScope: "workspace", vector: [0.1, 0.2, 0.3], sourceAgentId: "main", allowSensitiveShare: false }),
        /sensitive shared memory requires explicit approval/,
        `CRITICAL_TYPE ${type} must be blocked when allowSensitiveShare is false`,
      );
    }
  });

  it("N20-2-4 & N20-2-6: MemoryDB getRecentForGraph, _maybeReindex, shutdown(), and purgeExpiredThrottled drain TimeoutError.settlement and redact path", async () => {
    const warnings = [];
    const secretPath = "/tmp/secret-agent-path-n20-2-4/main";
    const db = new MemoryDB(secretPath, 3, { warn: (m) => warnings.push(String(m)), debug: () => {} });
    db.init = async () => {};
    db._assertTrustedPath = () => {};
    db._assertWritable = () => {};

    // 1. getRecentForGraph drains settlement and redacts dbPath + raw error.message
    const recentD = deferred();
    let recentSettled = false;
    recentD.promise.then(() => { recentSettled = true; });
    db.table = { query: () => ({ toArray: () => recentD.promise }), countRows: async () => 0 };
    db._read = async () => { throw new TimeoutError("MemoryDB.getRecentForGraph", 10, recentD.promise); };
    const recentCall = db.getRecentForGraph({ limit: 5 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(recentSettled, false);
    recentD.resolve([]);
    const rows = await recentCall;
    assert.deepEqual(rows, []);
    assert.equal(recentSettled, true);
    assert.ok(warnings.some((w) => w.includes("getRecentForGraph failed") && !w.includes(secretPath)));

    // 2. _maybeReindex drains TimeoutError.settlement and shutdown() waits for in-flight _maybeReindex before closing handles
    const reindexD = deferred();
    let reindexSettled = false;
    reindexD.promise.then(() => { reindexSettled = true; });
    let closedBeforeReindexSettled = false;
    db._read = async () => 10_000;
    db.ensureScalarIndexes = async () => {};
    db._write = async () => { throw new TimeoutError("MemoryDB.createIndex", 10, reindexD.promise); };
    db.table = {
      countRows: async () => 10_000,
      createIndex: () => reindexD.promise,
      close: () => { if (!reindexSettled) closedBeforeReindexSettled = true; },
    };
    const reindexPromise = db._maybeReindex();
    await new Promise((r) => setTimeout(r, 20));
    const shutdownPromise = db.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(closedBeforeReindexSettled, false, "shutdown must not close table handles before _maybeReindex settles");
    reindexD.resolve(undefined);
    await Promise.all([reindexPromise, shutdownPromise]);
    assert.equal(reindexSettled, true);
    assert.equal(closedBeforeReindexSettled, false);

    // 3. purgeExpiredThrottled awaits TimeoutError.settlement
    const db2 = new MemoryDB("/tmp/n20-2-6-purge", 3, { warn: () => {} });
    const purgeD = deferred();
    let purgeSettled = false;
    purgeD.promise.then(() => { purgeSettled = true; });
    db2.purgeExpired = async () => { throw new TimeoutError("MemoryDB.purgeExpired", 10, purgeD.promise); };
    const purgeCall = db2.purgeExpiredThrottled({ warn: () => {} });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(purgeSettled, false);
    purgeD.resolve(undefined);
    await purgeCall;
    assert.equal(purgeSettled, true);
  });

  it("N20-2-5: retroactive-interference, processRetrievalLedger, daily-consolidation, compaction, and gc-job drain settlement on timeout", async (t) => {
    // 1. applyRetroactiveInterference
    const riD = deferred();
    let riSettled = false;
    riD.promise.then(() => { riSettled = true; });
    const riCall = applyRetroactiveInterference({
      search: async () => { throw new TimeoutError("MemoryDB.search", 10, riD.promise); },
      update: async () => {},
    }, { id: "m1", vector: [0.1, 0.2, 0.3], text: "new fact" }, { logger: { warn: () => {} } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(riSettled, false);
    riD.resolve([]);
    const riRes = await riCall;
    assert.equal(riRes.ok, false);
    assert.equal(riSettled, true);

    // 2. processRetrievalLedger outer timeout waits for in-flight getById settlement and aborts remaining work
    const ledgerD = deferred();
    let ledgerSettled = false;
    ledgerD.promise.then(() => { ledgerSettled = true; });
    let updateCalls = 0;
    const ledgerCall = processRetrievalLedger({
      getById: async () => ledgerD.promise,
      update: async () => { updateCalls++; },
    }, {
      readRunState: () => ({}),
      readRetrievalLedger: async () => [{ id: "e1", timestamp: 100, selectedIds: ["11111111-1111-4111-8111-111111111111"] }],
      recordHook: () => {},
    }, { timeoutMs: 15, logger: { info: () => {}, warn: () => {} } });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(ledgerSettled, false);
    ledgerD.resolve({ id: "11111111-1111-4111-8111-111111111111", status: "active", text: "x" });
    const ledgerRes = await ledgerCall;
    assert.equal(ledgerRes.reason, "timeout");
    assert.equal(ledgerSettled, true);
    assert.equal(updateCalls, 0, "aborted ledger work must not start db.update after timeout");

    // 3. runConsolidation outer timeout waits for body settlement before releasing lock / returning
    const ws = makeTempDir("n20-2-5-dc-");
    t.after(() => rmSync(ws, { recursive: true, force: true }));
    const dcD = deferred();
    let dcSettled = false;
    dcD.promise.then(() => { dcSettled = true; });
    let purgeCalled = false;
    const dcCall = runConsolidation({
      init: async () => dcD.promise,
      purgeExpired: async () => { purgeCalled = true; },
    }, "main", { workspaceDir: ws, workspaceKey: "main", timeoutMs: 15, logger: { info: () => {}, warn: () => {} } });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(dcSettled, false);
    dcD.resolve(undefined);
    const dcRes = await dcCall;
    assert.equal(dcRes.reason, "timeout");
    assert.equal(dcSettled, true);
    assert.equal(purgeCalled, false, "aborted consolidation must stop before later stages");

    // 4. runMemoryCompaction outer timeout drains settlement before returning
    const mcD = deferred();
    let mcSettled = false;
    mcD.promise.then(() => { mcSettled = true; });
    const mcCall = runMemoryCompaction({
      table: { query: () => ({ where: () => ({ limit: () => ({ toArray: () => mcD.promise }), toArray: () => mcD.promise }), toArray: () => mcD.promise }) },
    }, { timeoutMs: 15, logger: { info: () => {}, warn: () => {} } });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(mcSettled, false);
    mcD.resolve([]);
    const mcRes = await mcCall;
    assert.equal(mcRes.note, "timeout");
    assert.equal(mcSettled, true);

    // 5. runGcJob outer timeout waits for body settlement and aborts archiving
    const gcRoot = makeTempDir("n20-2-5-gc-");
    t.after(() => rmSync(gcRoot, { recursive: true, force: true }));
    const { mkdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    mkdirSync(join(gcRoot, "agent1", "memories.lance"), { recursive: true });
    const gcD = deferred();
    let gcSettled = false;
    gcD.promise.then(() => { gcSettled = true; });
    let gcUpdateCalled = false;
    const gcCall = runGcJob({
      baseDbPath: gcRoot,
      policy: { minMemoryStrength: 0.5 },
      timeoutMs: 15,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      dbPool: {
        async withDb(_agentId, fn) {
          return fn({
            scanCollectable: async () => gcD.promise,
            getById: async () => ({ id: "m1", status: "active" }),
            update: async () => { gcUpdateCalled = true; },
          });
        },
      },
    });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(gcSettled, false);
    gcD.resolve([{ id: "m1", status: "active", memoryStrength: 0.1, createdAt: 1n }]);
    const gcRes = await gcCall;
    assert.equal(gcRes.reason, "timeout");
    assert.equal(gcSettled, true);
    assert.equal(gcUpdateCalled, false, "aborted GC job must not archive after timeout");
  });

  it("N20-2-7: db-adapter ensureAgentScalarIndexes collects listIndices timeout settlement and wikiDelete drains getById timeout settlement", async (t) => {
    // 1. db-adapter ensureAgentScalarIndexes outer catch drains listIndices settlement before optimizeTable returns
    const listD = deferred();
    let listSettled = false;
    listD.promise.then(() => { listSettled = true; });
    const adapterDir = makeTempDir("n20-2-7-adapter-");
    t.after(() => rmSync(adapterDir, { recursive: true, force: true }));
    const adapter = createDbAdapter({
      basePath: adapterDir,
      logger: { info: () => {}, warn: () => {}, debug: () => {} },
      getTable: async () => ({
        optimize: async () => ({ compaction: { filesRemoved: 0, filesAdded: 0 }, prune: { bytesRemoved: 0 } }),
        stats: async () => null,
        listIndices: () => { throw new TimeoutError("db-adapter.scalarIndexes.list:main", 10, listD.promise); },
        createIndex: async () => {},
      }),
    });
    const optCall = adapter.optimizeTable("main", { ensureScalarIndexes: true, crossProcessLock: false });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(listSettled, false);
    listD.resolve([]);
    const optRes = await optCall;
    assert.equal(optRes.ok, true);
    assert.equal(listSettled, true, "optimizeTable must wait for listIndices TimeoutError.settlement before releasing locks");

    // 2. wikiDelete awaits TimeoutError.settlement from db.getById before proceeding to fallback
    const getD = deferred();
    let getSettled = false;
    getD.promise.then(() => { getSettled = true; });
    let fallbackEnteredBeforeSettle = false;
    const targetId = "22222222-2222-4222-8222-222222222222";
    const wikiWs = makeTempDir("n20-2-7-wiki-");
    t.after(() => rmSync(wikiWs, { recursive: true, force: true }));
    const wikiCall = runWikiCommand({
      args: `delete id:${targetId}`,
      agentId: "main",
      chatKind: "private",
      userId: "u1",
      workspaceDir: wikiWs,
    }, {
      pool: {
        async withDb(_agentId, fn) {
          return fn({
            getById: async () => { throw new TimeoutError("MemoryDB.getById", 10, getD.promise); },
            table: {
              query: () => ({
                where: () => ({
                  limit: () => ({
                    toArray: async () => {
                      if (!getSettled) fallbackEnteredBeforeSettle = true;
                      return [];
                    },
                  }),
                }),
              }),
            },
          });
        },
      },
      embeddings: { embed: async () => [0.1, 0.2, 0.3] },
      ctx: { agentId: "main", chatKind: "private", userId: "u1", workspaceIdentity: "workspace:v1:ws" },
      cfg: {},
      workspaceDir: wikiWs,
      archiveDir: wikiWs,
      api: { logger: { debug: () => {}, warn: () => {} } },
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(getSettled, false);
    getD.resolve(null);
    await wikiCall;
    assert.equal(getSettled, true);
    assert.equal(fallbackEnteredBeforeSettle, false);
  });

  it("N20-2-8: executeCompactionMergeAction reports added=false / merge_add_failed on preInsert or non-store TimeoutError", async (t) => {
    const outDir = makeTempDir("n20-2-8-merge-");
    t.after(() => rmSync(outDir, { recursive: true, force: true }));
    const idA = "33333333-3333-4333-8333-333333333331";
    const idB = "33333333-3333-4333-8333-333333333332";
    const mergedId = "33333333-3333-4333-8333-333333333333";
    const now = Date.now();
    const makeRow = (id, text) => ({
      id,
      text,
      summary: text,
      category: "fact",
      type: "memory",
      importance: 0.7,
      status: "active",
      scope: "agent-private",
      agentId: "main",
      storedBy: "main",
      workspaceId: "",
      workspaceKey: "",
      ownerUserId: "",
      createdAt: now,
      updatedAt: now,
      sourceTimestamp: now,
      sourceMessageRole: "user",
      sourceMessageId: "",
      sessionKey: "agent:main:telegram:default:direct:42",
      sensitivity: "normal",
      sensitivitySource: "rules",
      validFrom: 0,
      validUntil: 0,
      expiresAt: 0,
      neverForget: 0,
      memoryClass: "standard",
      vector: [0.1, 0.2, 0.3],
    });
    const rowA = makeRow(idA, "Alice works at Acme Corp.");
    const rowB = makeRow(idB, "Alice is engineer at Acme Corp.");
    const memoryMap = new Map([[idA, rowA], [idB, rowB]]);
    const action = { type: "merge", id: idA, targetId: idB, mergedText: "Alice works as engineer at Acme Corp." };
    const table = {
      query: () => ({
        where: () => ({ toArray: async () => [rowA, rowB] }),
        toArray: async () => [rowA, rowB],
      }),
    };

    for (const makeErr of [
      (p) => Object.assign(new TimeoutError("MemoryDB.checkSchemaRow", 10, p), { preInsert: true }),
      (p) => new TimeoutError("MemoryDB.openTable", 10, p),
    ]) {
      const preD = deferred();
      let preSettled = false;
      preD.promise.then(() => { preSettled = true; });
      const err = makeErr(preD.promise);

      const call = executeCompactionMergeAction(
        table,
        action,
        memoryMap,
        { warn: () => {}, info: () => {} },
        outDir,
        null,
        {
          baseDbPath: outDir,
          agentId: "main",
          archived: false,
          preparedVector: [0.1, 0.2, 0.3],
          mergedId,
          lookup: async () => null,
          store: async () => { throw err; },
          verifyReplacement: async () => false,
          restrict: async () => {},
          revalidate: async () => true,
        },
      );
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(preSettled, false);
      preD.resolve(undefined);
      const res = await call;
      assert.equal(preSettled, true);
      assert.equal(res.ok, false);
      assert.equal(res.added, false);
      assert.equal(res.error, "merge_add_failed");
    }
  });
});
