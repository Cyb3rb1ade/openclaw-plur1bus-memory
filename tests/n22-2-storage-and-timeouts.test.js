import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { makeTempDir } from "./helpers/temp-dir.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { buildEdgesForSession } from "../lib/memory-graph.js";
import { getDbSize } from "../lib/garbage-collector.js";
import { safeUpdate, successorId } from "../lib/safe-update.js";
import { correctCard } from "../lib/telegram-commands/memory-edit.js";
import {
  queryMemoryAcrossAccessPools,
  findMemoryAcrossAccessPools,
} from "../lib/telegram-commands/memory-query.js";
import { withImportLock } from "../engine/memory-ops/import-lock.js";
import { applyDailyDecayBatch } from "../lib/jobs/memory-dynamics-maintenance.js";
import { ensureSharedPoolFtsIndexes } from "../lib/fts-index-maintenance.js";
import { createSensitivityStore } from "../lib/sensitivity-queue.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { createMediaStore } from "../engine/store/media-db.js";
import { expireOwnedReviewBundle, createOwnedReviewBundle } from "../lib/obsidian-review-authority.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeTimeoutError(label, settlement, extra = {}) {
  const err = new TimeoutError(label, 50);
  err.settlement = settlement;
  Object.assign(err, extra);
  return err;
}

test("N22-2-1 buildEdgesForSession handles BigInt createdAt and matches explicit sessionKey without connecting undefined sessions", async () => {
  const now = Date.parse("2026-12-19T12:00:00.000Z");
  const reqCtx = resolveMemoryRequestContext({ agentId: "main" });
  const baseMeta = {
    status: "active",
    epistemicStatus: "observed",
    expiresAt: 0,
    scope: "agent-private",
    agentId: "main",
    storedBy: "main",
    workspaceId: "",
    workspaceKey: "ws-main",
    ownerUserId: "",
    vector: [1, 0, 0],
    topics: [],
    entities: [],
  };

  const newMem = {
    ...baseMeta,
    id: "11111111-1111-4111-8111-111111111111",
    createdAt: new Date(now).toISOString(),
    sessionKey: "agent:main:telegram:direct:42",
  };
  const sameSessionExisting = {
    ...baseMeta,
    id: "22222222-2222-4222-8222-222222222222",
    createdAt: BigInt(now - 5 * 60_000),
    sessionKey: "agent:main:telegram:direct:42",
  };
  const otherSessionExisting = {
    ...baseMeta,
    id: "33333333-3333-4333-8333-333333333333",
    createdAt: BigInt(now - 2 * 60_000),
    sessionKey: "agent:main:telegram:direct:99",
  };
  const noSessionA = {
    ...baseMeta,
    id: "44444444-4444-4444-8444-444444444444",
    createdAt: BigInt(now - 1 * 60_000),
  };
  const noSessionNew = {
    ...baseMeta,
    id: "55555555-5555-4555-8555-555555555555",
    createdAt: new Date(now).toISOString(),
  };

  const edges = await buildEdgesForSession(
    [newMem, noSessionNew],
    [sameSessionExisting, otherSessionExisting, noSessionA],
    null,
    null,
    { requestContext: reqCtx },
  );

  const temporal = edges.filter((e) => e.type === "temporal");
  assert.equal(temporal.length, 1);
  assert.equal(temporal[0].source, sameSessionExisting.id);
  assert.equal(temporal[0].target, newMem.id);
});

test("N22-2-1 MemoryDB.getRecentForGraph normalizes BigInt createdAt to Number and matches sessionKey", async () => {
  const dir = makeTempDir("n22-2-1-recent-");
  const db = new MemoryDB(dir, 4);
  db.init = async () => true;
  db.initialized = true;
  db.schemaFieldNames = new Set(["id", "createdAt", "sessionKey", "status", "epistemicStatus"]);
  const rows = [
    { id: "a", createdAt: 1700000001000n, sessionKey: "sess-1", status: "active" },
    { id: "b", createdAt: 1700000005000n, sessionKey: "sess-2", status: "active" },
  ];
  db.table = {
    query: () => ({
      where: (clause) => ({
        select: () => ({ limit: () => ({ toArray: async () => (clause.includes("createdAt >=") ? [] : rows) }) }),
        limit: () => ({ toArray: async () => (clause.includes("createdAt >=") ? [] : rows) }),
      }),
    }),
  };

  const out = await db.getRecentForGraph({
    limit: 10,
    sessionId: "sess-1",
    includeGlobalRecent: false,
    fields: ["id", "createdAt", "sessionKey"],
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "a");
  assert.equal(typeof out[0].createdAt, "number");
  assert.equal(out[0].createdAt, 1700000001000);
});

test("N22-2-2 getDbSize traverses memories.lance subdirectories recursively and skips symlinks", {
  skip: process.platform === "win32" && "symlinks require elevated privileges on win32",
}, () => {
  const root = makeTempDir("n22-2-2-gc-size-");
  const outside = makeTempDir("n22-2-2-outside-");
  const dataDir = join(root, "memories.lance", "data");
  const versionsDir = join(root, "memories.lance", "_versions");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(versionsDir, { recursive: true });
  writeFileSync(join(dataDir, "part-0.lance"), Buffer.alloc(1200, 1));
  writeFileSync(join(versionsDir, "1.manifest"), Buffer.alloc(300, 2));
  writeFileSync(join(outside, "huge.bin"), Buffer.alloc(9000, 3));
  symlinkSync(join(outside, "huge.bin"), join(dataDir, "linked.lance"));
  symlinkSync(outside, join(root, "linked-dir"));

  assert.equal(getDbSize(root), 1500);
});

test("N22-2-3 safeUpdate settles MemoryDB.update.replace: timeout and correctCard audits late db-adapter.updateCard.update: commit", async () => {
  const oldId = "11111111-1111-4111-8111-111111111111";
  const nextId = successorId(oldId);
  const stored = new Map([[oldId, {
    id: oldId,
    text: "Original text",
    summary: "Original",
    status: "active",
    versionNumber: 1,
    updatedAt: 1000,
    scope: "agent-private",
    agentId: "main",
    storedBy: "main",
    workspaceId: "",
    workspaceKey: "",
    ownerUserId: "",
    sessionKey: "agent:main:telegram:direct:1",
    category: "fact",
    importance: 0.7,
    vector: [1, 0, 0],
    epistemicStatus: "observed",
    memoryKind: "memory",
    validFrom: 0,
    validUntil: 0,
    expiresAt: 0,
  }]]);

  const replaceGate = deferred();
  const fakeDb = {
    writeKey: (k) => k,
    getById: async (id) => stored.get(id) ?? null,
    store: async (entry) => { stored.set(entry.id, entry); },
    update: async (id, patch) => {
      throw makeTimeoutError(`MemoryDB.update.replace:${id}`, replaceGate.promise.then(() => {
        Object.assign(stored.get(id), patch);
        return { rowsUpdated: 1 };
      }));
    },
  };

  const pendingUpdate = safeUpdate(
    fakeDb,
    oldId,
    { text: "Updated text", vector: [1, 0, 0] },
    { updateSource: "user_correction", updateEvidence: "confirmed" },
    { skipDriftGate: true },
  );
  replaceGate.resolve();
  const res = await pendingUpdate;
  assert.equal(res.newId, nextId);
  assert.equal(stored.get(oldId).status, "superseded");

  // Part 2: correctCard with db.updateCard late supersede timeout writes audit log.
  const workDir = makeTempDir("n22-2-3-correct-");
  const archiveDir = join(workDir, "archive");
  const updateGate = deferred();
  let settledFlag = false;
  const mockAdapter = {
    getCard: async () => stored.get(nextId),
    updateCard: async () => {
      throw makeTimeoutError(
        `db-adapter.updateCard.update:main/${nextId}`,
        updateGate.promise.then(() => { settledFlag = true; return { rowsUpdated: 1 }; }),
      );
    },
  };

  const correctPromise = correctCard(mockAdapter, "main", nextId, "Final text", {
    archiveDir,
    workspaceDir: workDir,
    ctx: { agentId: "main", workspaceKey: "", userId: "1" },
  });
  updateGate.resolve();
  const corrected = await correctPromise;
  assert.equal(settledFlag, true);
  assert.equal(corrected.ok, true);
  assert.equal(corrected.newId, successorId(nextId));
  const auditPath = join(workDir, ".adaptive-learning", "destructive-ops.jsonl");
  assert.equal(existsSync(auditPath), true);
  assert.match(readFileSync(auditPath, "utf8"), /"event":"memory\.updated"/);
});

test("N22-2-4 queryMemoryAcrossAccessPools and findMemoryAcrossAccessPools await optional-pool TimeoutError settlements before releasing leases", async () => {
  const optQueryGate = deferred();
  const optFindGate = deferred();
  let queryLeaseReleased = false;
  let querySettled = false;
  let findLeaseReleased = false;
  let findSettled = false;

  const privatePool = {
    withReadDbs: async (_agent, fn) => fn([{
      namespace: "private",
      db: {
        init: async () => true,
        table: {
          query: () => ({
            where: () => ({
              select: () => ({
                toArray: async () => [],
                limit: () => ({ toArray: async () => [] }),
              }),
              limit: () => ({ toArray: async () => [] }),
            }),
          }),
        },
      },
    }]),
  };
  const sharedPoolQuery = {
    withWorkspaceReadDb: async (_ctx, fn) => {
      try {
        return await fn({
          init: async () => {
            throw makeTimeoutError("shared.init", optQueryGate.promise.then(() => { querySettled = true; }));
          },
        });
      } finally {
        queryLeaseReleased = true;
      }
    },
    withUserReadDb: async (_ctx, fn) => fn({ init: async () => false }),
  };

  const ctx = {
    ...resolveMemoryRequestContext({ agentId: "main", workspaceKey: "ws1" }),
    workspaceIdentity: "workspace:v1:ws1",
    userPrincipal: "user:v1:u1",
  };
  const qPromise = queryMemoryAcrossAccessPools({
    privatePool,
    sharedPool: sharedPoolQuery,
    agent: "main",
    parsed: { mode: "time", cutoffMs: 0, limit: 10, filters: {} },
    embeddings: { embed: async () => [1, 0, 0] },
    ctx,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(queryLeaseReleased, false, "shared lease must stay held while optional TimeoutError is unsettled");
  optQueryGate.resolve();
  const qRes = await qPromise;
  assert.deepEqual(qRes, []);
  assert.equal(querySettled, true);
  assert.equal(queryLeaseReleased, true);

  const sharedPoolFind = {
    withWorkspaceReadDb: async (_ctx, fn) => {
      try {
        return await fn({
          init: async () => {
            throw makeTimeoutError("shared.find.init", optFindGate.promise.then(() => { findSettled = true; }));
          },
        });
      } finally {
        findLeaseReleased = true;
      }
    },
    withUserReadDb: async (_ctx, fn) => fn({ init: async () => false }),
  };
  const fPromise = findMemoryAcrossAccessPools({
    privatePool,
    sharedPool: sharedPoolFind,
    agent: "main",
    id: "11111111-1111-4111-8111-111111111111",
    ctx,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(findLeaseReleased, false, "findMemoryAcrossAccessPools lease must wait for optional TimeoutError settlement");
  optFindGate.resolve();
  const fRes = await fPromise;
  assert.equal(fRes, null);
  assert.equal(findSettled, true);
  assert.equal(findLeaseReleased, true);
});

test("N22-2-5 withImportLock, expireOwnedReviewBundle, and media-db.putRow hold locks until TimeoutError settles", async () => {
  // 1. withImportLock holds lock until TimeoutError.settlement completes.
  const baseDbPath = makeTempDir("n22-2-5-locks-");
  const importGate = deferred();
  let importSettled = false;
  let secondEntered = false;
  const first = withImportLock(baseDbPath, "main", async () => {
    throw makeTimeoutError("import.store", importGate.promise.then(() => { importSettled = true; }));
  }).catch(() => "caught");
  await new Promise((r) => setTimeout(r, 20));
  const second = withImportLock(baseDbPath, "main", async () => {
    secondEntered = true;
    return "ok";
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(secondEntered, false, "second withImportLock caller must wait until first settlement finishes");
  importGate.resolve();
  assert.equal(await first, "caught");
  assert.equal(await second, "ok");
  assert.equal(importSettled, true);

  // 2. expireOwnedReviewBundle awaits inspect TimeoutError settlement before returning false and releasing bundle lock.
  const vaultPath = makeTempDir("n22-2-5-vault-");
  const policy = confirmedObsidianPolicy({
    baseDbPath,
    agentId: "main",
    workspaceIdentity: "workspace:v1:ws1",
    command: ["review", "prepare"],
  });
  const bundleId = "rb-11111111-1111-4111-8111-111111111111";
  createOwnedReviewBundle({
    policy,
    bundleId,
    bundle: {
      bundle: { bundleId, status: "pending_user_review", createdAt: "2026-10-01T08:00:00.000Z", vaultPath },
      items: [{ id: "item-1", status: "approved", pendingMemoryId: "11111111-1111-4111-8111-111111111111" }],
      hygieneItems: [],
    },
  });
  const expGate = deferred();
  let expSettled = false;
  const expPromise = expireOwnedReviewBundle(
    policy,
    bundleId,
    14,
    new Date("2026-12-01T08:00:00.000Z"),
    async () => {
      throw makeTimeoutError("review.inspect", expGate.promise.then(() => { expSettled = true; }));
    },
    () => true,
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(expSettled, false);
  expGate.resolve();
  assert.equal(await expPromise, false);
  assert.equal(expSettled, true);

  // 3. media-db.putRow awaits pre-write TimeoutError settlement before reading versions / restoring,
  //    and awaits restore TimeoutError settlement before rethrowing the original error.
  const mediaBase = makeTempDir("n22-2-5-media-");
  const preGate = deferred();
  const restoreGate = deferred();
  let preSettled = false;
  let restoreSettled = false;
  let readCount = 0;
  let readSawPreSettled = false;
  const existingRow = {
    id: "placeholder",
    memoryKind: "media",
    agentId: "main",
    storedBy: "main",
    mediaSha256: "a".repeat(64),
    sourceMessageId: "msg-1",
    sessionKey: "agent:main:telegram:direct:1",
    scope: "agent-private",
    workspaceId: "",
    workspaceKey: "",
    ownerUserId: "",
    vector: new Float32Array(768),
  };
  class MockPool {
    async withDb(_agentId, fn) {
      const fakeDb = {
        writeKey: (id) => `media:${id}`,
        init: async () => true,
        table: {
          query: () => ({
            where: () => ({
              toArray: async () => {
                readCount += 1;
                if (readCount === 1) return [existingRow];
                readSawPreSettled = preSettled;
                return [];
              },
            }),
          }),
        },
        _read: async (p) => p,
        _delete: async () => {
          throw makeTimeoutError("media.preDelete", preGate.promise.then(() => { preSettled = true; }));
        },
        store: async () => {},
        storeBatch: async () => {
          throw makeTimeoutError("media.preRestore", restoreGate.promise.then(() => { restoreSettled = true; }));
        },
      };
      return fn(fakeDb);
    }
    async shutdown() {}
  }
  const mediaStore = createMediaStore({
    baseDbPath: mediaBase,
    resolveIdentity: () => ({ provider: "test", model: "test", dimensions: 768 }),
    PoolClass: MockPool,
    logger: null,
  });
  const putPromise = mediaStore.putRow("main", {
    sourceMessageId: "msg-1",
    index: 0,
    mediaSha256: "a".repeat(64),
    modality: "image",
    mimeType: "image/png",
    blobState: "ok",
    blobPath: "img.png",
    origin: "telegram",
    derivedTextSource: "image-description",
    text: "img",
    vector: new Array(768).fill(0.1),
    storedBy: "main",
    sessionKey: "agent:main:telegram:direct:1",
    scope: "agent-private",
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readCount, 1, "must not call second readVersions before pre-write TimeoutError settles");
  preGate.resolve();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(readSawPreSettled, true, "second readVersions must observe pre-write settlement complete");
  assert.equal(restoreSettled, false);
  restoreGate.resolve();
  await assert.rejects(() => putPromise, TimeoutError);
  assert.equal(restoreSettled, true, "putRow must await restore TimeoutError settlement before rethrowing");
  await mediaStore.shutdown();
});

test("N22-2-6 findCaptureRowsBySourceMessageId does not start a parallel createIndex while timed-out index creation settles", async () => {
  const dir = makeTempDir("n22-2-6-idx-");
  const db = new MemoryDB(dir, 4);
  db.init = async () => true;
  db.initialized = true;
  db.schemaFieldNames = new Set(["id", "text", "sourceMessageId", "status"]);
  const idxGate = deferred();
  let createIndexCalls = 0;
  db._ensureCaptureSourceIndex = async () => {
    createIndexCalls += 1;
    throw makeTimeoutError("MemoryDB.captureSource.createIndex", idxGate.promise);
  };
  db.table = {
    query: () => ({
      where: () => ({
        select: () => ({ toArray: async () => [] }),
      }),
    }),
  };

  const msg1 = "msg-" + "1".repeat(64);
  const msg2 = "msg-" + "2".repeat(64);
  await assert.rejects(() => db.findCaptureRowsBySourceMessageId(msg1), TimeoutError);
  // Concurrent second call while settlement is pending must await settlement, not call _ensureCaptureSourceIndex again.
  const secondCall = db.findCaptureRowsBySourceMessageId(msg2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(createIndexCalls, 1, "must not launch a parallel createIndex while settlement is in flight");
  idxGate.resolve();
  const rows = await secondCall;
  assert.deepEqual(rows, []);
  assert.equal(createIndexCalls, 1);
});

test("N22-2-7 applyDailyDecayBatch stops before table.update when signal aborts during countQuery", async () => {
  const controller = new AbortController();
  let updateCalled = false;
  const fakeDb = {
    table: {
      schema: async () => ({ fields: [{ name: "scope", type: "utf8" }, { name: "agentId", type: "utf8" }] }),
      query: () => ({
        where: () => ({
          select: () => ({
            toArray: async () => {
              controller.abort(new Error("consolidation timeout"));
              return [{ scope: "agent-private", agentId: "main" }];
            },
          }),
        }),
      }),
      update: async () => { updateCalled = true; },
    },
  };
  await assert.rejects(
    () => applyDailyDecayBatch(fakeDb, { signal: controller.signal }),
    /consolidation timeout/,
  );
  assert.equal(controller.signal.aborted, true);
  assert.equal(updateCalled, false);
});

test("N22-2-8 fts-index-maintenance and sensitivity-queue redact error messages in warnings", async () => {
  const base = makeTempDir("n22-2-8-fts-");
  const poolDir = join(base, ".plur1bus-shared", "workspaces", "ws-1");
  mkdirSync(join(poolDir, "memories.lance"), { recursive: true });
  const SECRET = "zz_secret_n22_2_8_9988";
  const logs = [];
  const logger = {
    warn: (m) => logs.push(String(m)),
    debug: (m) => logs.push(String(m)),
    info: (m) => logs.push(String(m)),
  };

  await ensureSharedPoolFtsIndexes({
    baseDbPath: base,
    logger,
    lancedb: {
      connect: async () => { throw new Error(`connect boom ${SECRET}`); },
    },
  });

  const sq = createSensitivityStore({ baseDir: base, logger });
  sq.enqueue({ id: "mem-1", text: "secret text" }, "main");
  await sq.processBatch({
    complete: async () => { throw new Error(`llm boom ${SECRET}`); },
  });

  const joined = logs.join("\n");
  assert.ok(!joined.includes(SECRET), `secret leaked into logs: ${joined}`);
  assert.match(joined, /fts-index-maintenance:.*Error textLen=\d+ sha=[0-9a-f]{12}/);
  assert.match(joined, /plur1bus-sensitivity: classification failed: Error textLen=\d+ sha=[0-9a-f]{12}/);
});
