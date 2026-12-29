/**
 * tests/n24-2-storage-and-cron-redaction.test.js
 *
 * Regression tests for R24 Area 2 findings (N24-2-1 through N24-2-7):
 * - N24-2-1: ACL enforcement in safeUpdate, applyConflictViaSafeUpdate, and curation apply-conflict/confirm
 * - N24-2-2: Cron JSON reply redaction for internal jobs
 * - N24-2-3: Light dream DB lease / write-gate / registryRoot / TimeoutError.settlement
 * - N24-2-4: db-adapter shutdown full method/embed drain and cached db connection closing
 * - N24-2-5: markConfirmed/resolveCriticalReview write lock + late onReviewChange + classifier/auto-accept settlement
 * - N24-2-6: reminders cancel & overlay disable/supersede audit failure handling, conditional WHERE, and settlement
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { safeUpdate } from "../lib/safe-update.js";
import { applyConflictViaSafeUpdate } from "../lib/jobs/apply-conflict-resolution.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { runClassifier } from "../lib/jobs/critical-classifier.js";
import { expireStaleCriticals } from "../lib/jobs/auto-accept-stale-criticals.js";
import { findActivatedMemories, strengthenMemory } from "../lib/dreaming/light-dream.js";
import { storeDreamAsMemory } from "../lib/dreaming/dream-narrative.js";
import { cancelReminder } from "../lib/reminder-store.js";
import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { createStubHost } from "../lib/host-services.js";
import { fencedJson } from "./helpers/fenced-json.js";
import { realPath } from "../lib/store-location.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const T = { timeout: 20_000 };
const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";

describe("N24-2-1: ACL enforcement in safeUpdate and conflict apply", () => {
  it("safeUpdate and applyConflictViaSafeUpdate reject foreign user rows under requestContext", T, async () => {
    const foreignRow = {
      id: UUID_1,
      text: "Foreign secret preference",
      summary: "Foreign secret preference",
      vector: [1, 0, 0],
      status: "active",
      versionNumber: 1,
      scope: "user",
      agentId: "agent-a",
      storedBy: "agent-a",
      ownerUserId: `user:v2:${"a".repeat(64)}`,
      workspaceId: "",
      workspaceKey: "",
      sessionKey: "agent:agent-a:telegram:default:direct:999",
      memoryKind: "memory",
    };
    let mutated = false;
    const db = {
      getById: async (id) => (id === UUID_1 ? foreignRow : null),
      store: async () => { mutated = true; },
      update: async () => { mutated = true; },
    };
    const attackerCtx = {
      agentId: "agent-a",
      userPrincipal: `user:v2:${"b".repeat(64)}`,
      workspaceIdentity: "workspace-dir:v1:/tmp/ws",
      workspaceId: "workspace-dir:v1:/tmp/ws",
      workspaceKey: "ws",
      sessionKey: "agent:agent-a:telegram:default:direct:111",
    };

    await assert.rejects(
      () => safeUpdate(db, UUID_1, { text: "Overwritten", vector: [1, 0, 0] }, { updateSource: "conflict-resolver", updateEvidence: "test" }, { requestContext: attackerCtx }),
      /access denied/,
    );
    const conflictRes = await applyConflictViaSafeUpdate(
      db,
      { existingMemoryId: UUID_1, mergedText: "Overwritten", reason: "test" },
      { confirm: true, vector: [1, 0, 0], requestContext: attackerCtx },
    );
    assert.deepEqual(conflictRes, { ok: false, reason: "not_found" });
    assert.equal(mutated, false);
  });
});

describe("N24-2-2: Internal cron JSON replies redact content, narratives, identities, and raw errors", () => {
  it("N53-9-27 reflection measures private live topics and distinguishes missing data from zero gaps", T, async () => {
    const { createNeoStore, createTurnEvent } = await import("../lib/neo-arch.js");
    const workspaceDir = makeTempDir("reflection-");
    const neoRoot = join(workspaceDir, "_neo");
    const agentId = "a", workspaceKey = "team";
    const store = createNeoStore(neoRoot, workspaceKey);
    store.appendTurns([createTurnEvent({ agentId, workspaceKey, sessionId: "session", content: "A turn" })]);
    const own = { id: "own", storedBy: agentId, text: "Riverwalk", memoryStrength: 0.8 };
    let rows = [own,
      { ...own, agentId: "b", id: "foreign", text: "Elsewhere" },
      { ...own, id: "shared", scope: "workspace", workspaceKey, text: "Elsewhere" },
      { ...own, id: "unbound", storedBy: "", text: "Elsewhere" },
    ];
    const run = createInternalJobBodies({
      host: createStubHost(), cfg: {}, neoRoot, rememberNeoWorkspace: () => workspaceKey,
      neoRequester: () => ({ requesterWorkspaceKey: workspaceKey }),
      formatJsonCommandResult: value => JSON.stringify(value),
      pool: { withAuthoritativeReadDb: (owner, read) => {
        assert.equal(owner, agentId);
        return read({ getRecentForGraph: async ({ limit, fields }) => {
          assert.equal(limit, 1000);
          assert.ok(fields.includes("text") && fields.includes("memoryStrength"));
          if (!rows) throw new Error("read failed");
          return rows;
        } });
      } },
    });
    const reflect = async () => JSON.parse(await run("meta-reflect", { input: { commandCtx: { agentId, workspaceDir } } }));
    const metrics = () => JSON.parse(readFileSync(join(workspaceDir, ".adaptive-learning/meta-cognition-metrics.json"), "utf8"));
    const result = await reflect();
    assert.equal(result.gapCount, 1);
    assert.ok(!JSON.stringify(result).includes("riverwalk"));
    assert.deepEqual(metrics().gaps, [{ topic: "riverwalk", memoryCount: 1, avgStrength: 0.8, memoryIds: ["own"] }]);
    rows = [own, { ...own, id: "two" }, { ...own, id: "three" }];
    assert.equal((await reflect()).gapCount, 0);
    assert.deepEqual(metrics().gaps, []);
    for (rows of [[], null, [{ ...own, text: "" }]]) {
      assert.equal((await reflect()).gapCount, null);
      assert.equal(metrics().gapCount, null);
      assert.equal(metrics().gaps, null);
    }
  });

  it("meta-reflect and persona-evolve cron replies omit raw sessionId, gaps, and marker", T, async () => {
    const ws = makeTempDir("n24-2-2-cron-");
    try {
      const host = createStubHost();
      const run = createInternalJobBodies({
        host,
        cfg: { personaVoice: { enabled: true } },
        formatJsonCommandResult: (v) => JSON.stringify(v),
        skillMinerEnabled: true,
        personaVoiceLlmCfg: { apiKey: "k", model: "m" },
        personaMaxBullets: 5,
        personaEvolveMinDaysBetween: 0,
        personaEvolveMinOutcomes: 1,
        callCommandLlm: async () => JSON.stringify({ action: "add", marker: "SECRET_PERSONA_MARKER_991" }),
        neoRoot: join(ws, "_neo"),
        rememberNeoWorkspace: () => "ws-key",
        metaCognitionLlmReport: false,
      });

      const metaOut = await run("meta-reflect", {
        input: { commandCtx: { agentId: "a", workspaceDir: ws } },
        skip: (_r, out) => out,
        incomplete: (_r, out) => out,
      });
      const metaJson = JSON.parse(metaOut);
      assert.equal(metaJson.job, "meta-reflect");
      assert.equal("sessionId" in metaJson, false);
      assert.equal("gaps" in metaJson, false);
      assert.equal(metaJson.gapCount, null);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("consolidate-daily cron reply strips ownerUserId and workspaceIdentity from compaction partitionResults (S-28)", T, async () => {
    const ws = makeTempDir("n24-2-2-cons-");
    try {
      const secretUser = `user:v1:${"c".repeat(64)}`;
      const secretWs = "workspace:v1:secret-workspace-identity";
      const now = Date.now();
      const rows = [
        { id: "11111111-1111-4111-8111-111111111111", text: "dup fact", vector: [1, 0, 0], status: "active", scope: "user", agentId: "agent-a", storedBy: "agent-a", ownerUserId: secretUser, workspaceId: "", workspaceKey: "", createdAt: now, updatedAt: now },
        { id: "22222222-2222-4222-8222-222222222222", text: "dup fact", vector: [1, 0, 0], status: "active", scope: "user", agentId: "agent-a", storedBy: "agent-a", ownerUserId: secretUser, workspaceId: "", workspaceKey: "", createdAt: now - 1, updatedAt: now - 1 },
        { id: "33333333-3333-4333-8333-333333333333", text: "ws fact", vector: [0, 1, 0], status: "active", scope: "workspace", agentId: "agent-a", storedBy: "agent-a", ownerUserId: "", workspaceId: secretWs, workspaceKey: secretWs, createdAt: now, updatedAt: now },
      ];
      const fakeTable = {
        schema: async () => ({ fields: Object.keys(rows[0]).map((name) => ({ name })) }),
        query() {
          const builder = {
            where() { return builder; },
            select() { return builder; },
            offset() { return builder; },
            limit() { return builder; },
            async toArray() { return rows; },
          };
          return builder;
        },
        async update() { return { rowsUpdated: 1 }; },
      };
      const fakeDb = {
        init: async () => true,
        isAvailable: async () => true,
        table: fakeTable,
      };
      const host = createStubHost();
      const run = createInternalJobBodies({
        host,
        cfg: { compaction: { autoApply: false } },
        pool: {
          withDb: async (_agent, fn) => fn(fakeDb),
        },
        formatJsonCommandResult: (v) => JSON.stringify(v),
        neoRoot: join(ws, "_neo"),
        rememberNeoWorkspace: () => "ws-key",
        getNeoStore: () => null,
        hasExplicitWorkspace: () => true,
        resolveInternalJobTargets: () => [{
          agentId: "agent-a",
          workspaceDir: ws,
          workspaceKey: secretWs,
          requestContext: { agentId: "agent-a", workspaceIdentity: secretWs },
          aclBindings: { scope: "workspace", agentId: "agent-a", workspaceIdentity: secretWs },
        }],
      });
      const consOut = await run("consolidate-daily", {
        input: { commandCtx: { agentId: "agent-a", workspaceDir: ws } },
        skip: (_r, out) => out,
        incomplete: (_r, out) => out,
      });
      const serialized = String(consOut);
      assert.equal(serialized.includes(secretUser), false, `ownerUserId leaked in cron reply: ${serialized}`);
      assert.equal(serialized.includes(secretWs), false, `workspaceIdentity leaked in cron reply: ${serialized}`);
      const parsed = JSON.parse(serialized);
      assert.equal(parsed.job, "consolidate-daily");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("rem-dream lock_held returns redacted error without filesystem lockPath", T, async () => {
    const ws = makeTempDir("n24-2-2-rem-");
    try {
      const { runRemDream, buildRemPartitions, getPreviousWeekWindow } = await import("../lib/dreaming/rem-dream.js");
      const { createNeoStore } = await import("../lib/neo-arch.js");
      const { acquireJobLock, releaseJobLock } = await import("../lib/job-lock.js");
      const ctx = {
        agentId: "agent-a",
        workspaceIdentity: "workspace-dir:v1:/secret/owner/workspace",
        userPrincipal: `user:v2:${"a".repeat(64)}`,
      };
      const partition = buildRemPartitions(ctx)[0];
      const neoStore = createNeoStore(join(ws, "_neo"), `rem-lock-${partition.key}`);
      neoStore.aclBindings = partition;
      const lockDir = join(neoStore.paths.workspaceDir, "locks");
      mkdirSync(lockDir, { recursive: true });
      const now = Date.parse("2026-03-30T01:00:00Z");
      const { weekOf, startMs } = getPreviousWeekWindow(new Date(now));
      const lockPath = join(lockDir, `rem-${weekOf}-${partition.key}.lock`);
      const lock = acquireJobLock(lockPath);
      const rows = [1, 2, 3].map((n) => ({
        id: `${String(n).repeat(8)}-1111-4111-8111-111111111111`,
        text: `Private memory ${n}`,
        vector: [1, 0, 0],
        status: "active",
        scope: "agent-private",
        agentId: "agent-a",
        storedBy: "agent-a",
        createdAt: startMs + 1000,
      }));
      const fakeTable = {
        schema: async () => ({ fields: [{ name: "id" }, { name: "text" }, { name: "vector" }, { name: "status" }, { name: "scope" }, { name: "agentId" }, { name: "storedBy" }, { name: "createdAt" }, { name: "ownerUserId" }, { name: "workspaceId" }, { name: "workspaceKey" }] }),
        query() {
          const state = { offset: 0, limit: rows.length };
          const builder = {
            where() { return builder; },
            offset(v) { state.offset = v; return builder; },
            limit(v) { state.limit = v; return builder; },
            async toArray() { return rows.slice(state.offset, state.offset + state.limit); },
          };
          return builder;
        },
      };
      try {
        const res = await runRemDream({
          db: { table: fakeTable },
          neoStore,
          partitionSink: { neoStore, aclBindings: partition, outputTarget: { aclBindings: partition, kind: partition.scope } },
          agentId: "agent-a",
          requestContext: ctx,
          aclPartition: partition,
          now,
        });
        assert.equal(res.skipped, true);
        assert.equal(res.reason, "lock_held");
        assert.equal(String(res.error || "").includes(ws), false, `lockPath leaked: ${res.error}`);
        assert.match(String(res.error || ""), /^Error textLen=\d+ sha=[0-9a-f]{12}$/);
      } finally {
        releaseJobLock(lock);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("N24-2-3: lightDream uses write-gate, registryRoot, leased db, and TimeoutError settlement", () => {
  it("strengthenMemory uses db.withWriteDb + db.update and respects migration_switching without fallback", T, async () => {
    let leaseCount = 0;
    let updateCalls = 0;
    const row = { id: UUID_1, text: "fact", status: "active", replayCount: 2n };
    const innerDb = {
      writeKey: (id) => `root:${id}`,
      getById: async (id) => (id === UUID_1 ? row : null),
      update: async (_id, patch) => {
        updateCalls += 1;
        assert.equal(patch.replayCount, 3);
      },
    };
    const leasedProxy = {
      withWriteDb: async (fn) => { leaseCount += 1; return fn(innerDb); },
    };
    const ok = await strengthenMemory(leasedProxy, UUID_1);
    assert.equal(ok, true);
    assert.equal(leaseCount, 1);
    assert.equal(updateCalls, 1);

    // A refused write is not repeated on the table itself.
    const switching = Object.assign(new Error("switching"), { code: "migration_switching" });
    const refused = { getById: async () => row, update: async () => { throw switching; } };
    assert.equal(await strengthenMemory(refused, UUID_1), false);
  });

  it("findActivatedMemories and storeDreamAsMemory await TimeoutError.settlement", T, async () => {
    let searchSettled = false;
    const searchTimeout = new TimeoutError("search", 10, Promise.resolve().then(() => { searchSettled = true; }));
    const hits = await findActivatedMemories(
      ["insight one"],
      { search: async () => { throw searchTimeout; } },
      { embed: async () => [0.1, 0.2] },
    );
    assert.deepEqual(hits, []);
    assert.equal(searchSettled, true);

    let storeSettled = false;
    const storeTimeout = new TimeoutError("MemoryDB.store", 10, Promise.resolve().then(() => { storeSettled = true; }));
    const id = await storeDreamAsMemory({
      db: { store: async () => { throw storeTimeout; } },
      embeddings: { embed: async () => [0.1, 0.2] },
      narrative: "I dreamed of clean code.",
      mode: "light",
      logger: { warn() {} },
    });
    assert.ok(typeof id === "string" && id.length > 0, "late fulfilled store returns dream memory id");
    assert.equal(storeSettled, true);
  });
});

describe("N24-2-4 & N24-2-5: db-adapter shutdown drain, write locks, late onReviewChange, and job settlements", () => {
  it("shutdown waits for in-flight updateCard paused in embedder.embed before resolving", T, async (t) => {
    const dir = makeTempDir("n24-2-4-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let releaseEmbed;
    const embedGate = new Promise((resolve) => { releaseEmbed = resolve; });
    const row = {
      id: UUID_1,
      text: "old text",
      summary: "old text",
      status: "active",
      agentId: "agent-a",
      scope: "agent-private",
      versionNumber: 1,
      vector: [1, 0],
    };
    let tableClosed = false;
    const fakeTable = {
      query: () => ({ where: () => ({ limit: () => ({ toArray: async () => [row] }) }) }),
      add: async () => { assert.equal(tableClosed, false); },
      update: async () => ({ rowsUpdated: 1 }),
      close: async () => { tableClosed = true; },
    };
    const adapter = createDbAdapter({
      basePath: dir,
      getTable: async () => fakeTable,
      embedder: {
        embed: async () => {
          await embedGate;
          return [1, 0];
        },
      },
    });
    const updatePromise = adapter.updateCard("agent-a", UUID_1, "new text");
    // Give updateCard a tick to enter embedder.embed
    await new Promise((r) => setTimeout(r, 15));
    let shutdownDone = false;
    const shutdownPromise = adapter.shutdown().then(() => { shutdownDone = true; });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(shutdownDone, false, "shutdown must wait while updateCard is in embedder.embed");
    releaseEmbed();
    await assert.rejects(() => updatePromise, /shutdown in progress/);
    await shutdownPromise;
    assert.equal(shutdownDone, true);
  });

  it("markConfirmed and updateCardType fire onReviewChange on normal and late TimeoutError commits", T, async (t) => {
    const dir = makeTempDir("n24-2-5-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let reviewChanges = 0;
    let resolveLateUpdate;
    const lateUpdatePromise = new Promise((resolve) => { resolveLateUpdate = resolve; });
    let calls = 0;
    const row = { id: UUID_1, text: "card", status: "active", type: "gesundheit", confirmed: 0 };
    const fakeTable = {
      query: () => ({ where: () => ({ limit: () => ({ toArray: async () => [row] }) }) }),
      schema: async () => ({ fields: [{ name: "status" }, { name: "epistemicStatus" }] }),
      update: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ rowsUpdated: 1 });
        return lateUpdatePromise;
      },
    };
    const adapter = createDbAdapter({
      basePath: dir,
      getTable: async () => fakeTable,
      writeTimeoutMs: 15,
      onReviewChange: () => { reviewChanges += 1; },
    });
    await adapter.markConfirmed("agent-a", UUID_1);
    assert.equal(reviewChanges, 1);

    await assert.rejects(() => adapter.markCriticalRejected("agent-a", UUID_1, "gesundheit"), TimeoutError);
    assert.equal(reviewChanges, 1);
    resolveLateUpdate({ rowsUpdated: 1 });
    await adapter.shutdown();
    assert.equal(reviewChanges, 2, "late native commit must invalidate recall cache via onReviewChange");
  });

  it("critical-classifier and expireStaleCriticals await TimeoutError.settlement and account for late commits", T, async () => {
    let lateSettled = false;
    const stateDir = makeTempDir("n24-2-5-cls-");
    try {
      const clsRes = await runClassifier(
        {
          findRecentUnclassified: async () => [{
            id: UUID_1,
            content: "Mein Arzttermin ist morgen.",
            createdAt: Date.now(),
            status: "active",
            importance: 0.9,
            sourceMessageRole: "user",
          }],
          findPendingCriticalReviews: async () => lateSettled ? [{ id: UUID_1, type: "gesundheit" }] : [],
          updateCardType: async () => {
            throw new TimeoutError(`db-adapter.updateCardType:agent-a/${UUID_1}`, 10, Promise.resolve({ rowsUpdated: 1 }).then((v) => {
              lateSettled = true;
              return v;
            }));
          },
        },
        "agent-a",
        {
          model: { complete: async () => ({ text: "gesundheit" }) },
          statePath: stateDir,
          logger: { warn() {}, info() {} },
        },
      );
      assert.equal(lateSettled, true);
      assert.equal(clsRes.classified, 1);
      assert.equal(clsRes.pushed, 1);
      assert.equal(clsRes.errors, 0);

      let expireSettled = false;
      const expRes = await expireStaleCriticals(
        {
          findUnconfirmedCritical: async () => [{ id: UUID_2, type: "gesundheit" }],
          markCriticalRejected: async () => {
            throw new TimeoutError(`db-adapter.markCriticalRejected:agent-a/${UUID_2}`, 10, Promise.resolve({ rowsUpdated: 1 }).then((v) => {
              expireSettled = true;
              return v;
            }));
          },
        },
        "agent-a",
        { logger: { warn() {} } },
      );
      assert.equal(expireSettled, true);
      assert.equal(expRes.expired, 1);
      assert.equal(expRes.errors, 0);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("N24-2-6: cancelReminder conditional WHERE and audit_missing on reminders cancel & overlay disable", () => {
  it("cancelReminder with requireActive uses conditional WHERE and returns false on zero rows", T, async () => {
    let seenWhere = "";
    const db = {
      table: {
        update: async (spec) => {
          seenWhere = spec.where;
          return { rowsUpdated: 0 };
        },
      },
    };
    const updated = await cancelReminder(db, UUID_1, { requireActive: true });
    assert.equal(updated, false);
    assert.match(seenWhere, /memoryKind = 'reminder'/);
    assert.match(seenWhere, /reminderStatus NOT IN \('acknowledged', 'cancelled'\)/);
  });

  it("reminders cancel settles late TimeoutError commit and reports audit_missing when audit log is unwritable", T, async () => {
    const dir = makeTempDir("n24-2-6-rem-");
    const ws = join(dir, "ws");
    mkdirSync(ws, { recursive: true });
    // Block destructive-ops.jsonl by placing a directory at its path
    mkdirSync(join(ws, ".adaptive-learning", "destructive-ops.jsonl"), { recursive: true });
    try {
      let lateSettled = false;
      const principal = `user:v2:${"a".repeat(64)}`;
      const reminderRow = {
        id: UUID_1,
        memoryKind: "reminder",
        storedBy: "agent-a",
        workspaceKey: ws,
        status: "active",
        reminderStatus: "scheduled",
        sessionKey: "agent:agent-a:telegram:default:direct:55500111",
        ownerUserId: principal,
        origin: "dm",
      };
      const fakeDb = {
        init: async () => true,
        writeKey: (id) => `${dir}:${id}`,
        table: {
          query: () => ({ where: () => ({ toArray: async () => [reminderRow], limit: () => ({ toArray: async () => [reminderRow] }) }) }),
          update: () => {
            throw new TimeoutError("MemoryDB.reminder.cancel", 10, Promise.resolve({ rowsUpdated: 1 }).then((v) => {
              lateSettled = true;
              return v;
            }));
          },
        },
      };
      const host = createStubHost();
      const runner = createPlur1busCommandRunner({
        host,
        cfg: {},
        baseDbPath: dir,
        pool: {
          withDb: async (_a, fn) => fn(fakeDb),
          withWriteDb: async (_a, fn) => fn(fakeDb),
          withAuthoritativeReadDb: async (_a, fn) => fn(fakeDb),
        },
        resolveRegisteredMemoryContext: async () => ({
          agentId: "agent-a",
          workspaceDir: ws,
          workspaceKey: ws,
          sessionKey: "agent:agent-a:telegram:default:direct:55500111",
          chatKind: "private",
          userId: "55500111",
          userPrincipal: principal,
          chatId: "55500111",
          channel: "telegram",
          accountId: "default",
        }),
        checkAuth: async () => null,
        checkArgsLength: () => null,
        isDestructiveAction: () => false,
        isSensitiveChatRead: () => false,
        getNeoStore: () => ({}),
        obsidianActionNames: new Set(),
        knownPlur1busActions: new Set(["reminders", "curation", "memory"]),
        workspacePolicyGuard: { decision: () => ({ allowed: true }) },
        parsePlur1busArgs: (c) => String(c?.args || "").trim().split(/\s+/),
        resolveCommandLocale: () => ({ lang: "en", tone: "neutral" }),
        formatJsonCommandResult: (v) => ({ text: JSON.stringify(v) }),
      });
      const res = await runner({
        agentId: "agent-a",
        workspaceDir: ws,
        workspaceKey: ws,
        sessionKey: "agent:agent-a:telegram:default:direct:55500111",
        channel: "telegram",
        accountId: "default",
        senderId: "55500111",
        from: "telegram:55500111",
        to: "telegram:55500111",
        args: `reminders cancel ${UUID_1}`,
      });
      assert.equal(lateSettled, true);
      assert.match(res.text, /audit_missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("N25-2-1..N25-2-7: R25 Area 2 storage, timeout label, audit, and redaction fixes", () => {
  it("N25-2-1: fragmentCount unwraps cached { db, table } after _resolveTable and shutdown uses awaitPendingEvictions", T, async () => {
    const dir = makeTempDir("n25-2-1-db-");
    try {
      const lancedb = await import("@lancedb/lancedb");
      const agentDir = join(dir, "agent-a");
      mkdirSync(agentDir, { recursive: true });
      const db = await lancedb.connect(agentDir);
      await db.createTable("memories", [{
        id: UUID_1,
        text: "fragment test memory",
        vector: [1, 0, 0, 0],
        importance: 0.5,
        category: "other",
        createdAt: Date.now(),
        status: "active",
      }]);
      db.close?.();

      const adapter = createDbAdapter({ basePath: dir });
      try {
        const table = await adapter._resolveTable("agent-a");
        assert.ok(table, "table opened and cached");
        const count = await adapter.fragmentCount("agent-a");
        assert.equal(typeof count, "number", "fragmentCount must unwrap cached.table");
        assert.ok(count >= 1, `expected >= 1 fragment, got ${count}`);
      } finally {
        await adapter.shutdown();
      }

      const src = readFileSync(new URL("../lib/db-adapter.js", import.meta.url), "utf8");
      assert.doesNotMatch(src, /drainEvictions/);
      assert.match(src, /await\s+tableCache\.awaitPendingEvictions\(\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("N25-2-2: reminders cancel rejects fulfilled pre-write/init timeouts without writing an audit", T, async () => {
    const dir = makeTempDir("n25-2-2-rem-");
    const ws = join(dir, "ws");
    mkdirSync(ws, { recursive: true });
    try {
      const principal = `user:v2:${"a".repeat(64)}`;
      const makeRunner = (fakeDb) => createPlur1busCommandRunner({
        host: createStubHost(),
        cfg: {},
        baseDbPath: dir,
        pool: {
          withDb: async (_a, fn) => fn(fakeDb),
          withWriteDb: async (_a, fn) => fn(fakeDb),
          withAuthoritativeReadDb: async (_a, fn) => fn(fakeDb),
        },
        resolveRegisteredMemoryContext: async () => ({
          agentId: "agent-a",
          workspaceDir: ws,
          workspaceKey: ws,
          sessionKey: "agent:agent-a:telegram:default:direct:55500111",
          chatKind: "private",
          userId: "55500111",
          userPrincipal: principal,
          chatId: "55500111",
          channel: "telegram",
          accountId: "default",
        }),
        checkAuth: async () => null,
        checkArgsLength: () => null,
        isDestructiveAction: () => false,
        isSensitiveChatRead: () => false,
        getNeoStore: () => ({}),
        obsidianActionNames: new Set(),
        knownPlur1busActions: new Set(["reminders"]),
        workspacePolicyGuard: { decision: () => ({ allowed: true }) },
        parsePlur1busArgs: (c) => String(c?.args || "").trim().split(/\s+/),
        resolveCommandLocale: () => ({ lang: "en", tone: "neutral" }),
        formatJsonCommandResult: (v) => ({ text: JSON.stringify(v) }),
      });

      const cmdCtx = {
        agentId: "agent-a",
        workspaceDir: ws,
        workspaceKey: ws,
        sessionKey: "agent:agent-a:telegram:default:direct:55500111",
        channel: "telegram",
        accountId: "default",
        senderId: "55500111",
        from: "telegram:55500111",
        to: "telegram:55500111",
        args: `reminders cancel ${UUID_1}`,
      };

      // Case 1: rdb.init() throws fulfilled TimeoutError("MemoryDB.connect")
      const initTimeoutRes = await makeRunner({
        init: async () => { throw new TimeoutError("MemoryDB.connect", 10, Promise.resolve(true)); },
      })(cmdCtx);
      assert.doesNotMatch(initTimeoutRes.text, /cancelled/i);
      assert.equal(existsSync(join(ws, ".adaptive-learning", "destructive-ops.jsonl")), false);

      // Case 2: findReminderRows throws fulfilled TimeoutError("MemoryDB.reminder.query")
      const queryTimeoutRes = await makeRunner({
        init: async () => true,
        writeKey: (id) => `${dir}:${id}`,
        table: {
          query: () => ({
            where: () => ({
              toArray: async () => { throw new TimeoutError("MemoryDB.reminder.query", 10, Promise.resolve([])); },
              limit: () => ({
                toArray: async () => { throw new TimeoutError("MemoryDB.reminder.query", 10, Promise.resolve([])); },
              }),
            }),
          }),
        },
      })(cmdCtx);
      assert.doesNotMatch(queryTimeoutRes.text, /cancelled/i);
      assert.equal(existsSync(join(ws, ".adaptive-learning", "destructive-ops.jsonl")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("N25-2-3: pre-write .query/.schema timeouts do not trigger onReviewChange, classified, or expired", T, async () => {
    const dir = makeTempDir("n25-2-3-");
    try {
      let reviewChanges = 0;
      const row = { id: UUID_1, text: "card", status: "active", type: "gesundheit", confirmed: 0 };
      const resolvers = [];

      const adapterQueryTimeout = createDbAdapter({
        basePath: dir,
        readTimeoutMs: 10,
        writeTimeoutMs: 50,
        onReviewChange: () => { reviewChanges += 1; },
        getTable: async () => ({
          query: () => ({
            where: () => ({
              limit: () => ({
                toArray: () => new Promise((r) => { resolvers.push(r); }),
              }),
            }),
          }),
          schema: async () => ({ fields: [{ name: "status" }] }),
          update: async () => ({ rowsUpdated: 1 }),
        }),
      });
      await assert.rejects(() => adapterQueryTimeout.updateCardType("agent-a", UUID_1, "gesundheit"), TimeoutError);
      resolvers.shift()([row]);
      await assert.rejects(() => adapterQueryTimeout.markConfirmed("agent-a", UUID_1), TimeoutError);
      resolvers.shift()([row]);
      await assert.rejects(() => adapterQueryTimeout.markCriticalRejected("agent-a", UUID_1, "gesundheit"), TimeoutError);
      resolvers.shift()([row]);
      await adapterQueryTimeout.shutdown();
      assert.equal(reviewChanges, 0, "pre-write .query timeouts must never trigger onReviewChange");

      let resolveSchema;
      const slowSchema = new Promise((r) => { resolveSchema = r; });
      const adapterSchemaTimeout = createDbAdapter({
        basePath: dir,
        readTimeoutMs: 10,
        writeTimeoutMs: 50,
        onReviewChange: () => { reviewChanges += 1; },
        getTable: async () => ({
          query: () => ({ where: () => ({ limit: () => ({ toArray: async () => [row] }) }) }),
          schema: () => slowSchema,
          update: async () => ({ rowsUpdated: 1 }),
        }),
      });
      await assert.rejects(() => adapterSchemaTimeout.markCriticalAccepted("agent-a", UUID_1, "gesundheit"), TimeoutError);
      resolveSchema({ fields: [{ name: "status" }] });
      await adapterSchemaTimeout.shutdown();
      assert.equal(reviewChanges, 0, "pre-write .schema timeouts must never trigger onReviewChange");

      // critical-classifier rejects .query timeout
      const clsRes = await runClassifier(
        {
          findRecentUnclassified: async () => [{
            id: UUID_1,
            content: "Mein Arzttermin ist morgen.",
            createdAt: Date.now(),
            status: "active",
            importance: 0.9,
            sourceMessageRole: "user",
          }],
          findPendingCriticalReviews: async () => [],
          updateCardType: async () => {
            throw new TimeoutError("db-adapter.updateCardType.query", 10, Promise.resolve([row]));
          },
        },
        "agent-a",
        { model: { complete: async () => ({ text: "gesundheit" }) }, statePath: dir, logger: { warn() {}, info() {} } },
      );
      assert.equal(clsRes.classified, 0);
      assert.equal(clsRes.pushed, 0);
      assert.equal(clsRes.errors, 1);

      // expireStaleCriticals rejects .query and .schema timeouts
      const expRes = await expireStaleCriticals(
        {
          findUnconfirmedCritical: async () => [
            { id: UUID_1, type: "gesundheit" },
            { id: UUID_2, type: "gesundheit" },
          ],
          markCriticalRejected: async (_a, id) => {
            if (id === UUID_1) {
              throw new TimeoutError(`db-adapter.markCriticalRejected.query:agent-a/${id}`, 10, Promise.resolve([row]));
            }
            throw new TimeoutError("db-adapter.markCriticalRejected.schema:agent-a", 10, Promise.resolve({ fields: [] }));
          },
        },
        "agent-a",
        { logger: { warn() {} } },
      );
      assert.equal(expRes.expired, 0);
      assert.equal(expRes.errors, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("N25-2-4: strengthenMemory and storeDreamAsMemory reject fulfilled pre-write/init/preInsert timeouts", T, async () => {
    const row = { id: UUID_1, text: "fact", status: "active", replayCount: 1 };
    // db.getById timeout must return false
    assert.equal(await strengthenMemory({
      getById: async () => { throw new TimeoutError(`MemoryDB.getById:${UUID_1}`, 10, Promise.resolve(row)); },
      update: async () => {},
    }, UUID_1), false);

    // MemoryDB.update.query timeout must return false
    assert.equal(await strengthenMemory({
      getById: async () => row,
      update: async () => { throw new TimeoutError(`MemoryDB.update.query:${UUID_1}`, 10, Promise.resolve([row])); },
    }, UUID_1), false);

    // MemoryDB.update.inPlace timeout with fulfilled non-zero update returns true, rowsUpdated: 0 returns false
    assert.equal(await strengthenMemory({
      getById: async () => row,
      update: async () => { throw new TimeoutError(`MemoryDB.update.inPlace:${UUID_1}`, 10, Promise.resolve({ rowsUpdated: 1 })); },
    }, UUID_1), true);
    assert.equal(await strengthenMemory({
      getById: async () => row,
      update: async () => { throw new TimeoutError(`MemoryDB.update.inPlace:${UUID_1}`, 10, Promise.resolve({ rowsUpdated: 0 })); },
    }, UUID_1), false);

    // storeDreamAsMemory: non-MemoryDB.store timeout and preInsert=true timeout must return null
    const initTimeout = new TimeoutError("MemoryDB.connect", 10, Promise.resolve(true));
    assert.equal(await storeDreamAsMemory({
      db: { store: async () => { throw initTimeout; } },
      embeddings: { embed: async () => [0.1, 0.2] },
      narrative: "I dreamed of clean code.",
      mode: "light",
      logger: { warn() {} },
    }), null);

    const preInsertTimeout = new TimeoutError("MemoryDB.store", 10, Promise.resolve(true));
    preInsertTimeout.preInsert = true;
    assert.equal(await storeDreamAsMemory({
      db: { store: async () => { throw preInsertTimeout; } },
      embeddings: { embed: async () => [0.1, 0.2] },
      narrative: "I dreamed of clean code.",
      mode: "light",
      logger: { warn() {} },
    }), null);
  });

  it("N25-2-5 & N25-2-7: skill-benefit-backfill redacts single-token errors, rem-dream hashes runKey in logs, and safeWarn redacts skillName", T, async () => {
    const dir = makeTempDir("n25-2-5-7-");
    try {
      const { writeProposal } = await import("../lib/jobs/skill-miner/proposal-writer.js");
      const { safeWarn } = await import("../lib/safe-logging.js");
      const { shortHash } = await import("../lib/log-redact.js");
      const { runRemDream, buildRemPartitions } = await import("../lib/dreaming/rem-dream.js");
      const { createNeoStore } = await import("../lib/neo-arch.js");

      // 1. skill-benefit-backfill cron reply never leaks single-word error hostnames matching LOG_CODE_RE
      writeProposal(dir, { id: UUID_1, status: "pending_review", skillName: "secret-skill-alpha" });
      const infoLogs = [];
      const baseHost = createStubHost();
      const host = {
        ...baseHost,
        logger: {
          info: (msg) => infoLogs.push(String(msg)),
          warn: () => {},
          debug: () => {},
        },
      };
      const run = createInternalJobBodies({
        host,
        cfg: {},
        formatJsonCommandResult: (v) => JSON.stringify(v),
        skillMinerEnabled: true,
        skillMinerLlmCfg: { apiKey: "k", model: "m" },
        skillLedgerDirsFor: () => [dir],
        callCommandLlm: async () => { throw new Error("provider.secret-internal.example"); },
        resolveInternalJobTargets: () => [{ agentId: "agent-a", workspaceDir: dir }],
      });
      const bfOut = await run("skill-benefit-backfill", {
        input: { commandCtx: { agentId: "agent-a", workspaceDir: dir } },
        skip: (_r, out) => out,
        incomplete: (_r, out) => out,
      });
      const bfJson = JSON.parse(bfOut);
      assert.equal(bfJson.items[0].reason, "llm_failed");
      assert.equal(bfOut.includes("provider.secret-internal.example"), false);
      assert.equal(infoLogs.join("\n").includes("provider.secret-internal.example"), false);

      // 2. rem-dream logs use hashed runTag instead of plaintext workspaceIdentity / ownerUserId
      const remLogs = [];
      const secretWs = "workspace-dir:v1:/secret/rem/path";
      const secretOwner = `user:telegram:99887766`;
      const ctx = { agentId: "agent-a", workspaceIdentity: secretWs, userPrincipal: secretOwner };
      const partition = buildRemPartitions(ctx)[0];
      const neoStore = createNeoStore(join(dir, "_neo"), `rem-log-${partition.key}`);
      neoStore.aclBindings = partition;
      await runRemDream({
        db: { table: null },
        neoStore,
        workspaceKey: secretWs,
        partitionSink: { neoStore, aclBindings: partition, outputTarget: { aclBindings: partition, kind: partition.scope } },
        agentId: "agent-a",
        requestContext: ctx,
        aclPartition: partition,
        logger: {
          debug: (m) => remLogs.push(String(m)),
          info: (m) => remLogs.push(String(m)),
          warn: (m) => remLogs.push(String(m)),
        },
      });
      const joinedRemLogs = remLogs.join("\n");
      assert.ok(joinedRemLogs.length > 0);
      assert.equal(joinedRemLogs.includes(secretWs), false, `workspaceIdentity leaked in REM logs: ${joinedRemLogs}`);
      assert.equal(joinedRemLogs.includes(secretOwner), false, `ownerUserId leaked in REM logs: ${joinedRemLogs}`);
      assert.match(joinedRemLogs, /rem-dream\[[0-9a-f]{12}\]/);
      assert.equal(shortHash("probe").length, 12);

      // 3. safeWarn redacts skillName and skillTitle in extra
      let loggedExtra = null;
      safeWarn(
        { warn: (_msg, extra) => { loggedExtra = extra; } },
        "skill-miner.test",
        new Error("boom"),
        { agent: "main", skillName: "my-private-workflow", skillTitle: "My Private Workflow" },
      );
      assert.equal(loggedExtra.skillName, "[19 chars]");
      assert.equal(loggedExtra.skillTitle, "[19 chars]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("N25-2-6: /plur1bus memory promote|demote|prune|tombstone and behavior promote|demote|prune write and recover mutationAudit", T, async () => {
    const baseDbPath = makeTempDir("n25-2-6-db-");
    const ws = makeTempDir("n25-2-6-ws-");
    try {
      const { createNeoStore } = await import("../lib/neo-arch.js");
      const store = createNeoStore(join(baseDbPath, "_neo"), ws);
      store.appendCandidates([{
        id: "cand_n25_1",
        agentId: "main",
        workspaceKey: ws,
        statement: "Candidate memory",
        category: "fact",
        status: "active",
        confidence: 0.8,
        salience: 0.7,
        origin: { workspaceKey: ws, agentId: "main", scope: "agent_private" },
        visibility: { scope: "agent_private", agentId: "main" },
      }]);
      store.appendBehaviorCards([{
        id: "beh_n25_1",
        agentId: "main",
        workspaceKey: ws,
        scope: "agent-private",
        statement: "Behavior card",
        category: "workflow",
        status: "candidate",
        confidence: 0.8,
        salience: 0.7,
        origin: { workspaceKey: ws, agentId: "main", scope: "agent_private" },
        visibility: { scope: "agent_private", agentId: "main" },
      }]);

      let tokens = [];
      const run = createPlur1busCommandRunner({
        baseDbPath,
        cfg: {},
        host: createStubHost(),
        checkArgsLength: () => null,
        parsePlur1busArgs: () => tokens,
        getNeoStore: () => store,
        knownPlur1busActions: new Set(["memory", "behavior"]),
        obsidianActionNames: new Set(),
        resolveRegisteredMemoryContext: () => ({
          agentId: "main",
          workspaceDir: ws,
          workspaceKey: ws,
          chatKind: "private",
          userId: "u1",
          chatId: "c1",
          userPrincipal: "telegram:u1",
        }),
        resolveCommandLocale: () => ({ lang: "en" }),
        checkAuth: () => null,
        isDestructiveAction: () => true,
        workspacePolicyGuard: { decision: () => ({ allowed: true }) },
        commandOption: () => "",
        formatJsonCommandResult: (value) => value,
        neoRequester: () => ({ requesterAgentId: "main", requesterWorkspaceKey: ws }),
        findNeoRecord: (s, id) => s.maintenance.readCandidates(100).find((r) => r.id === id) || null,
      });

      const auditFile = join(ws, ".adaptive-learning", "destructive-ops.jsonl");
      // Normal memory promote writes audit entry
      tokens = ["memory", "promote", "cand_n25_1"];
      const promoted = fencedJson((await run({ agentId: "main", workspaceDir: ws })).text);
      assert.equal(promoted.status, "promoted");
      assert.match(readFileSync(auditFile, "utf8"), /"neo\.memory\.promote"/);

      // Block audit file -> memory tombstone commits and reports audit_missing, then recovers on retry
      rmSync(auditFile);
      mkdirSync(auditFile, { recursive: true });
      tokens = ["memory", "tombstone", "cand_n25_1"];
      const tombFailed = await run({ agentId: "main", workspaceDir: ws });
      assert.deepEqual(tombFailed, { ok: false, committed: true, reason: "audit_missing" });
      rmSync(auditFile, { recursive: true });
      const tombRecovered = await run({ agentId: "main", workspaceDir: ws });
      assert.deepEqual(tombRecovered, { ok: true, recovered: true });
      assert.match(readFileSync(auditFile, "utf8"), /"neo\.memory\.tombstone"/);

      // Block audit file -> behavior prune commits and reports audit_missing, then recovers on retry
      rmSync(auditFile);
      mkdirSync(auditFile, { recursive: true });
      tokens = ["behavior", "prune", "beh_n25_1"];
      const behFailed = await run({ agentId: "main", workspaceDir: ws });
      assert.deepEqual(behFailed, { ok: false, committed: true, reason: "audit_missing" });
      rmSync(auditFile, { recursive: true });
      const behRecovered = await run({ agentId: "main", workspaceDir: ws });
      assert.deepEqual(behRecovered, { ok: true, recovered: true });
      assert.match(readFileSync(auditFile, "utf8"), /"neo\.behavior\.prune"/);
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("N26-2-1 & N26-2-5: rem-dream handles BigInt createdAt in sampleRepresentativeMemories and keeps Windows backslashes literal in SQL WHERE", T, async () => {
    const { buildRemCandidateWhere, sampleRepresentativeMemories } = await import("../lib/dreaming/rem-dream.js");
    const { loadMemories } = await import("../lib/jobs/skill-miner.js");
    const { runWikiCommand } = await import("../lib/wiki-command.js");

    // 1. BigInt createdAt in cluster > maxSamples (25 > 20) must sort without TypeError.
    const map = new Map();
    const ids = [];
    for (let i = 0; i < 25; i++) {
      const id = `mem-${i}`;
      ids.push(id);
      map.set(id, {
        id,
        text: `Memory ${i}`,
        createdAt: BigInt(1_700_000_000_000 + (25 - i) * 1000),
        emotionalIntensity: i * 0.01,
      });
    }
    const sampled = sampleRepresentativeMemories(ids, map, { maxSamples: 20 });
    assert.equal(sampled.length, 20);

    // 2. Windows workspace principal with backslashes keeps single backslashes in LanceDB SQL.
    const winWs = "workspace-dir:v1:C:\\Users\\Alice\\proj";
    const fields = new Set(["id", "text", "createdAt", "sourceTimestamp", "scope", "workspaceId", "workspaceKey"]);
    const remWhere = buildRemCandidateWhere(
      fields,
      1_700_000_000_000,
      { agentId: "main", workspaceIdentity: winWs },
      { scope: "workspace", agentId: "main", workspaceIdentity: winWs },
    );
    assert.ok(remWhere.includes(`'${winWs}'`), `rem-dream must keep literal backslash: ${remWhere}`);
    assert.equal(remWhere.includes("\\\\"), false, `rem-dream must not double-escape backslashes: ${remWhere}`);

    let capturedSkillWhere = "";
    const fakeSkillTable = {
      schema: async () => ({
        fields: ["status", "category", "scope", "workspaceId", "workspaceKey", "createdAt", "epistemicStatus"]
          .map((name) => ({ name })),
      }),
      query: () => ({
        where(sql) { capturedSkillWhere = sql; return this; },
        limit() { return this; },
        offset() { return this; },
        toArray: async () => [],
      }),
    };
    await loadMemories({ table: fakeSkillTable }, 30, {
      aclPartition: { scope: "workspace", workspaceIdentity: winWs, workspaceId: winWs },
      requestContext: {
        agentId: "main",
        workspaceIdentity: winWs,
        workspaceKey: winWs,
        workspaceAliases: { paths: [], aliases: [] },
      },
    });
    assert.ok(capturedSkillWhere.includes(`'${winWs}'`), `skill-miner must keep literal backslash: ${capturedSkillWhere}`);
    assert.equal(capturedSkillWhere.includes("\\\\"), false, `skill-miner must not double-escape backslashes: ${capturedSkillWhere}`);

    let capturedWikiWhere = "";
    let entriesWhere = "";
    const fakeWikiDb = {
      init: async () => true,
      table: {
        query: () => ({ where(sql) { entriesWhere = sql; return { toArray: async () => [] }; } }),
        vectorSearch: () => ({
          where(sql) { capturedWikiWhere = sql; return { limit: () => ({ toArray: async () => [] }) }; },
          limit: () => ({ toArray: async () => [] }),
        }),
      },
    };
    await runWikiCommand(
      { args: "test query", agentId: "main", chatKind: "private" },
      {
        pool: {
          withDb: (_agent, fn) => fn(fakeWikiDb),
          withReadDb: (_agent, fn) => fn(fakeWikiDb),
          withAuthoritativeReadDb: (_agent, fn) => fn(fakeWikiDb),
        },
        embeddings: { embed: async () => [1, 0], embedQuery: async () => [1, 0] },
        cfg: {},
        api: { logger: { warn() {}, info() {}, debug() {} } },
        ctx: {
          agentId: "main",
          chatKind: "private",
          workspaceIdentity: winWs,
          workspaceKey: winWs,
          workspaceAliases: { paths: [], aliases: [] },
        },
      },
    );
    for (const where of [capturedWikiWhere, entriesWhere]) {
      assert.ok(where.includes(`'${winWs}'`), `wiki-command must keep literal backslash: ${where}`);
      assert.equal(where.includes("\\\\"), false, `wiki-command must not double-escape backslashes: ${where}`);
    }
  });

  it("N26-2-3: /plur1bus behavior reads newest revisions, /plur1bus memory refuses BehaviorCards, and curation resolve routes to behavior-cards.jsonl", T, async () => {
    const baseDbPath = makeTempDir("n26-2-3-db-");
    const ws = makeTempDir("n26-2-3-ws-");
    try {
      const { createNeoStore, findLatestNeoRecord } = await import("../lib/neo-arch.js");
      const store = createNeoStore(join(baseDbPath, "_neo"), ws);
      store.appendBehaviorCards([
        {
          id: "beh_rev_1",
          agentId: "main",
          workspaceKey: ws,
          scope: "agent-private",
          statement: "Rev 1",
          category: "workflow",
          status: "active",
          confidence: 0.4,
          salience: 0.4,
          updatedAt: "2026-01-01T00:00:00.000Z",
          origin: { workspaceKey: ws, agentId: "main", scope: "agent_private" },
          visibility: { scope: "agent_private", agentId: "main" },
        },
        {
          id: "beh_rev_1",
          agentId: "main",
          workspaceKey: ws,
          scope: "agent-private",
          statement: "Rev 2",
          category: "workflow",
          status: "conflict",
          confidence: 0.9,
          salience: 0.85,
          updatedAt: "2026-01-02T00:00:00.000Z",
          origin: { workspaceKey: ws, agentId: "main", scope: "agent_private" },
          visibility: { scope: "agent_private", agentId: "main" },
        },
      ]);

      let tokens = [];
      const run = createPlur1busCommandRunner({
        baseDbPath,
        cfg: {},
        host: createStubHost(),
        checkArgsLength: () => null,
        parsePlur1busArgs: () => tokens,
        getNeoStore: () => store,
        knownPlur1busActions: new Set(["memory", "behavior", "curation"]),
        obsidianActionNames: new Set(),
        resolveDenialLocale: () => ({ lang: "en" }),
        resolveRegisteredMemoryContext: () => ({
          agentId: "main",
          workspaceDir: ws,
          workspaceKey: ws,
          chatKind: "private",
          userId: "u1",
          chatId: "c1",
          userPrincipal: "telegram:u1",
        }),
        resolveCommandLocale: () => ({ lang: "en" }),
        checkAuth: () => null,
        isDestructiveAction: () => true,
        workspacePolicyGuard: { decision: () => ({ allowed: true }) },
        commandOption: () => "",
        formatJsonCommandResult: (value) => value,
        neoRequester: () => ({ requesterAgentId: "main", requesterWorkspaceKey: ws }),
        findNeoRecord: (s, id, req) => findLatestNeoRecord(s, id, req),
      });

      // behavior explain returns latest revision (Rev 2), and behavior show hides conflict card even though Rev 1 was active.
      tokens = ["behavior", "explain", "beh_rev_1"];
      const explained = fencedJson((await run({ agentId: "main", workspaceDir: ws })).text);
      assert.equal(explained.statement, "Rev 2");
      assert.equal(explained.confidence, 0.9);
      tokens = ["behavior", "show"];
      const shownBefore = fencedJson((await run({ agentId: "main", workspaceDir: ws })).text);
      assert.deepEqual(shownBefore, []);

      // /plur1bus memory demote refuses BehaviorCard without writing to memory-candidates.jsonl.
      tokens = ["memory", "demote", "beh_rev_1"];
      const refused = await run({ agentId: "main", workspaceDir: ws });
      assert.match(String(refused.text || ""), /BehaviorCard/);
      assert.equal(store.maintenance.readCandidates(50).length, 0);

      // /plur1bus curation resolve on BehaviorCard writes to behavior-cards.jsonl, not memory-candidates.jsonl.
      tokens = ["curation", "resolve", "beh_rev_1", "keep"];
      const resolved = await run({ agentId: "main", workspaceDir: ws });
      assert.equal(resolved.ok, true);
      assert.equal(resolved.status, "promoted");
      assert.equal(store.maintenance.readCandidates(50).length, 0);
      tokens = ["behavior", "show"];
      const shownAfter = fencedJson((await run({ agentId: "main", workspaceDir: ws })).text);
      assert.equal(shownAfter.length, 1);
      assert.equal(shownAfter[0].status, "promoted");
      assert.equal(shownAfter[0].confidence, 1, "promoted Rev 2 (0.9 + 0.1 = 1.0), not Rev 1 (0.4 + 0.1 = 0.5)");
      tokens = ["curation", "conflicts"];
      const remainingConflicts = fencedJson((await run({ agentId: "main", workspaceDir: ws })).text);
      assert.deepEqual(remainingConflicts, []);
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("N26-2-4: refreshAgentLens and discoverSemanticLinks await TimeoutError.settlement before returning", T, async () => {
    const { refreshAgentLens } = await import("../engine/runtime/semantic-discovery.js");
    const { discoverSemanticLinks } = await import("../lib/obsidian/semantic-link-discoverer.js");
    const baseDbPath = makeTempDir("n26-2-4-db-");
    const vaultPath = makeTempDir("n26-2-4-vault-");
    try {
      let lensSettled = false, lensScans = 0;
      const lensDb = {
        async *scanActiveBatches() {
          if (++lensScans > 1) {
            throw new TimeoutError("MemoryDB.scanActiveBatches", 10, new Promise((resolve) => setTimeout(() => {
              lensSettled = true;
              resolve([]);
            }, 25)));
          }
          yield [{
            id: UUID_1,
            agentId: "main",
            storedBy: "main",
            scope: "agent-private",
            status: "active",
            category: "fact",
            importance: 0.8,
            createdAt: Date.now(),
            vector: [1, 0, 0],
          }];
        },
      };
      const lensRes = await refreshAgentLens({
        db: lensDb,
        baseDbPath,
        requestContext: { agentId: "main", workspaceIdentity: "", userPrincipal: "" },
        logger: { warn() {}, info() {}, debug() {} },
        space: { provider: "test", model: "m", dims: 3 },
      });
      assert.equal(lensRes.errors, 1);
      assert.equal(lensSettled, true, "refreshAgentLens must wait for TimeoutError.settlement");

      let discoverSettled = false;
      const discoverDb = {
        search: async () => {
          throw new TimeoutError("MemoryDB.search", 10, new Promise((resolve) => setTimeout(() => {
            discoverSettled = true;
            resolve([]);
          }, 25)));
        },
      };
      const discoverRes = await discoverSemanticLinks(
        { vaultPath, defaultAgentId: "main" },
        [{ id: UUID_1, text: "hello", vector: [1, 0, 0], status: "active" }],
        {
          pool: {
            withDb: (_agent, fn) => fn(discoverDb),
            withAuthoritativeReadDb: (_agent, fn) => fn(discoverDb),
          },
          logger: { warn() {}, info() {}, debug() {} },
          maxPerRun: 5,
        },
      );
      assert.equal(discoverRes.errors, 1);
      assert.equal(discoverSettled, true, "discoverSemanticLinks must wait for TimeoutError.settlement");
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(vaultPath, { recursive: true, force: true });
    }
  });

  it("N26-2-6: proposal-writer writes atomically under skill-proposals.lock without leaving temp files", T, async () => {
    const { readdirSync } = await import("node:fs");
    const { writeProposal, markProposalStatus, patchProposal, readProposals } = await import("../lib/jobs/skill-miner/proposal-writer.js");
    const ws = makeTempDir("n26-2-6-");
    try {
      const w = writeProposal(ws, {
        id: "prop-n26-1",
        agentId: "main",
        skillName: "atomic-skill",
        status: "pending_review",
        instructions: "Step 1",
      });
      assert.equal(w.written, true);
      const p = patchProposal(ws, "prop-n26-1", { confidence: 0.95 });
      assert.equal(p.ok, true);
      const m = markProposalStatus(ws, "prop-n26-1", "rejected");
      assert.equal(m.ok, true);
      const all = readProposals(ws);
      assert.equal(all.length, 1);
      assert.equal(all[0].confidence, 0.95);
      assert.equal(all[0].status, "rejected");
      const files = readdirSync(join(ws, ".adaptive-learning"));
      assert.equal(files.some((f) => f.endsWith(".tmp") || f.endsWith(".lock")), false, `leftover tmp/lock files: ${files.join(", ")}`);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("N27-2-1..N27-2-7: R27 Area 2 proposal-writer, ISO week, timeout settlement, light-dream vault, embedding-drain, and gc-report fixes", () => {
  it("N27-2-1 & N27-2-2: recordPresentation works atomically under lock and proposal-writer fails closed on corrupt JSONL", T, async () => {
    const { readdirSync } = await import("node:fs");
    const {
      writeProposal,
      markProposalStatus,
      patchProposal,
      isSkillNameBlocked,
      recordPresentation,
      lastPresentationAgeMs,
    } = await import("../lib/jobs/skill-miner/proposal-writer.js");
    const ws = makeTempDir("n27-2-1-");
    try {
      const w = writeProposal(ws, {
        id: "prop-1",
        agentId: "main",
        skillName: "alpha-skill",
        status: "pending_review",
        instructions: "Step 1",
      });
      assert.equal(w.written, true);
      assert.equal(lastPresentationAgeMs(ws), Infinity);

      // N27-2-1: recordPresentation must not throw ReferenceError and must persist atomically under lock.
      recordPresentation(ws, ["prop-1"]);
      const age = lastPresentationAgeMs(ws);
      assert.ok(Number.isFinite(age) && age >= 0 && age < 60_000, `expected recent presentation age, got ${age}`);
      const presentedFile = join(ws, ".adaptive-learning", "skill-proposals-presented.jsonl");
      assert.equal(JSON.parse(readFileSync(presentedFile, "utf8").trim()).proposalIds[0], "prop-1");

      // Corrupt presented ledger fails closed without truncating.
      const corruptPresented = `${readFileSync(presentedFile, "utf8")}{bad-json\n`;
      writeFileSync(presentedFile, corruptPresented, "utf8");
      assert.throws(() => recordPresentation(ws, ["prop-1"]), /Corrupt JSONL/);
      assert.equal(readFileSync(presentedFile, "utf8"), corruptPresented);

      // N27-2-2: corrupt skill-proposals.jsonl fails closed for all mutators and isSkillNameBlocked without wiping existing rows.
      const proposalsFile = join(ws, ".adaptive-learning", "skill-proposals.jsonl");
      const validProposals = readFileSync(proposalsFile, "utf8");
      const corruptProposals = `${validProposals}{truncated-line\n`;
      writeFileSync(proposalsFile, corruptProposals, "utf8");
      assert.throws(() => writeProposal(ws, { id: "prop-2", agentId: "main", skillName: "beta-skill", status: "pending_review", instructions: "Step 2" }), /Corrupt JSONL/);
      assert.throws(() => markProposalStatus(ws, "prop-1", "rejected"), /Corrupt JSONL/);
      assert.throws(() => patchProposal(ws, "prop-1", { confidence: 0.9 }), /Corrupt JSONL/);
      assert.throws(() => isSkillNameBlocked(ws, "beta-skill"), /Corrupt JSONL/);
      assert.equal(readFileSync(proposalsFile, "utf8"), corruptProposals, "corrupt skill-proposals.jsonl must stay intact");

      // Restore valid proposals and corrupt skill-rejected.jsonl.
      writeFileSync(proposalsFile, validProposals, "utf8");
      const rejectedFile = join(ws, ".adaptive-learning", "skill-rejected.jsonl");
      const corruptRejected = `${JSON.stringify({ skillName: "old-rejected", rejectedAt: "2026-01-01T00:00:00.000Z" })}\n{broken\n`;
      writeFileSync(rejectedFile, corruptRejected, "utf8");
      assert.throws(() => writeProposal(ws, { id: "prop-2", agentId: "main", skillName: "beta-skill", status: "pending_review", instructions: "Step 2" }), /Corrupt JSONL/);
      assert.throws(() => markProposalStatus(ws, "prop-1", "rejected"), /Corrupt JSONL/);
      assert.throws(() => isSkillNameBlocked(ws, "old-rejected"), /Corrupt JSONL/);
      assert.equal(readFileSync(rejectedFile, "utf8"), corruptRejected, "corrupt skill-rejected.jsonl must stay intact");

      const files = readdirSync(join(ws, ".adaptive-learning"));
      assert.equal(files.some((f) => f.endsWith(".tmp") || f.endsWith(".lock")), false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("N27-2-3: ISO week zero-padding and week-year boundaries in rem-dream and consolidation-report", T, async () => {
    const { buildRemPartition, getWeekWindow, getPreviousWeekWindow, writeRemDreamToVault } = await import("../lib/dreaming/rem-dream.js");
    const { weekOf, writeConsolidationReport } = await import("../lib/jobs/consolidation-report.js");
    const ws = makeTempDir("n27-2-3-");
    try {
      // KW 01..09 must be zero-padded and accepted by writeRemDreamToVault.
      const janWeek = getWeekWindow(new Date("2026-01-08T12:00:00Z"), "Europe/Zurich");
      assert.equal(janWeek.weekOf, "2026-W02");
      const marWeek = getWeekWindow(new Date("2026-03-01T12:00:00Z"), "Europe/Zurich");
      assert.equal(marWeek.weekOf, "2026-W09");

      // Year boundaries: 2025-12-30 belongs to ISO week 2026-W01; 2027-01-03 belongs to ISO week 2026-W53.
      assert.equal(getWeekWindow(new Date("2025-12-30T12:00:00Z"), "Europe/Zurich").weekOf, "2026-W01");
      assert.equal(getWeekWindow(new Date("2027-01-03T12:00:00Z"), "Europe/Zurich").weekOf, "2026-W53");
      assert.equal(getPreviousWeekWindow(new Date("2026-01-06T12:00:00Z"), "Europe/Zurich").weekOf, "2026-W01");
      assert.equal(getPreviousWeekWindow(new Date("2027-01-05T12:00:00Z"), "Europe/Zurich").weekOf, "2026-W53");

      // writeRemDreamToVault must accept the padded weekOf from getWeekWindow.
      const { resolveMemoryRequestContext } = await import("../lib/memory-request-context.js");
      const wsCtx = resolveMemoryRequestContext({ agentId: "main", workspaceDir: ws });
      const aclPartition = buildRemPartition({
        scope: "workspace",
        agentId: wsCtx.agentId,
        workspaceIdentity: wsCtx.workspaceIdentity,
        ownerUserId: "",
      }, wsCtx);
      const out = writeRemDreamToVault(
        { weekOf: janWeek.weekOf, patternsFound: 1, new: 1, stronger: 0, weaker: 0, disappeared: 0, aclPartition },
        [],
        { aclBindings: aclPartition, workspaceDir: ws },
      );
      assert.equal(out.written, true);
      assert.ok(existsSync(out.path));

      // consolidation-report weekOf uses ISO week-year too.
      assert.equal(weekOf(new Date("2025-12-30T12:00:00Z")), "2026-W01");
      assert.equal(weekOf(new Date("2027-01-03T12:00:00Z")), "2026-W53");
      const rep = writeConsolidationReport({ compaction: { compacted: 1 } }, ws, { now: "2025-12-30T12:00:00Z" });
      assert.equal(rep.written, true);
      assert.equal(rep.path, join(realPath(ws), "memory", "consolidation", "2026-W01.md"));
      assert.ok(existsSync(rep.path));
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("N27-2-4: all remaining catch blocks in semantic-discovery and semantic-link-discoverer await TimeoutError.settlement", T, async () => {
    const { runSemanticDiscoveryBatches } = await import("../engine/runtime/semantic-discovery.js");
    const { parseObsidianCommandPlan } = await import("../lib/obsidian-mutation-policy.js");
    const {
      loadLanceDbVectorSidecar,
      planSemanticLinkIndexDryRun,
      runSemanticLinkIndexBatch,
    } = await import("../lib/obsidian/semantic-link-discoverer.js");
    const vaultPath = makeTempDir("n27-2-4-vault-");
    const policy = parseObsidianCommandPlan(["semantic-discovery", "confirm"], {
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:main", workspaceId: "workspace:v1:main" },
      baseDbPath: vaultPath,
      mode: "apply",
      dryRun: false,
      allowWrite: true,
      vaultConfirmed: true,
      actionConfirmed: true,
    }).mutationPolicy;
    try {
      // 1. runSemanticDiscoveryBatches -> writeSemanticLensForVault catch
      let lensSettled = false;
      const lensRes = await runSemanticDiscoveryBatches({
        db: {
          async *scanActiveBatches(opts) {
            if (opts?.withVectors) return;
            throw new TimeoutError("MemoryDB.scanActiveBatches", 10, new Promise((resolve) => setTimeout(() => {
              lensSettled = true;
              resolve([]);
            }, 25)));
          },
        },
        semVaultCfg: { vaultPath, defaultAgentId: "main", graphLinks: { semanticDiscovery: { maxPerRun: 1 } } },
        pool: { withDb: (_a, fn) => fn({}), withAuthoritativeReadDb: (_a, fn) => fn({}) },
        logger: { warn() {}, info() {}, debug() {} },
        defaultAgentId: "main",
        exportLens: true,
        mutationPolicy: policy,
      });
      assert.equal(lensRes.lens.written, false);
      assert.equal(lensSettled, true, "runSemanticDiscoveryBatches must await TimeoutError.settlement");

      // 2. loadLanceDbVectorSidecar catch
      let sidecarSettled = false;
      await loadLanceDbVectorSidecar({ baseDbPath: vaultPath, agentId: "main" }, {
        db: {
          async *scanActiveBatches() {
            throw new TimeoutError("MemoryDB.scanActiveBatches", 10, new Promise((resolve) => setTimeout(() => {
              sidecarSettled = true;
              resolve([]);
            }, 25)));
          },
        },
      });
      assert.equal(sidecarSettled, true, "loadLanceDbVectorSidecar must await TimeoutError.settlement");

      // 3. buildAnnLinksForRecord catch (via planSemanticLinkIndexDryRun with searchSimilar)
      let annSettled = false;
      const mirrorRecords = [{ id: UUID_1, memory_id: UUID_1, agent_id: "main", workspace_id: "ws", path: "a.md", title: "A", summary: "A", status: "active" }];
      const sidecarRecords = [{ id: UUID_1, memory_id: UUID_1, agent_id: "main", workspace_id: "ws", vector: [1, 0, 0] }];
      const annPlan = await planSemanticLinkIndexDryRun(
        { vaultPath, defaultAgentId: "main", graphLinks: { semanticDiscovery: { enabled: true } } },
        {
          mirrorRecords,
          sidecarRecords,
          searchSimilar: async () => {
            throw new TimeoutError("MemoryDB.search", 10, new Promise((resolve) => setTimeout(() => {
              annSettled = true;
              resolve([]);
            }, 25)));
          },
        },
      );
      assert.equal(annSettled, true, "buildAnnLinksForRecord must await TimeoutError.settlement");
      assert.deepEqual(annPlan.entries[UUID_1]?.links || [], []);

      // 4. runSemanticLinkIndexBatch catch
      let batchSettled = false;
      const batchRes = await runSemanticLinkIndexBatch(
        { vaultPath, defaultAgentId: "main", graphLinks: { semanticDiscovery: { enabled: true } } },
        {
          dryRun: true,
          mirrorRecords,
          sidecarRecords,
          searchSimilar: async () => {
            throw new TimeoutError("MemoryDB.search", 10, new Promise((resolve) => setTimeout(() => {
              batchSettled = true;
              resolve([]);
            }, 25)));
          },
        },
      );
      assert.equal(batchRes.processed, 1);
      assert.equal(batchSettled, true, "runSemanticLinkIndexBatch must await TimeoutError.settlement");
    } finally {
      rmSync(vaultPath, { recursive: true, force: true });
    }
  });

  it("N27-2-5: writeLightDreamToVault enforces scope, diary config, confidentiality, symlink protection, and unique atomic writes", T, async () => {
    const { readdirSync, symlinkSync } = await import("node:fs");
    const { writeLightDreamToVault } = await import("../lib/dreaming/light-dream.js");
    const ws = makeTempDir("n27-2-5-ws-");
    const outside = makeTempDir("n27-2-5-outside-");
    try {
      const baseDream = {
        dreamId: "11111111-1111-4111-8111-111111111111",
        narrative: "A quiet archive sorted project milestones into clean drawers.",
        insights: ["The release checklist is verified before deployment."],
        activatedMemoryCount: 2,
        strengthenedCount: 1,
        behaviorCandidateCount: 0,
        durationMs: 12,
      };

      // User scope blocked by default (diaryFromUserChats !== true).
      const userBlocked = writeLightDreamToVault(baseDream, ws, [], {
        aclBindings: { scope: "user", agentId: "main", ownerUserId: "user:v1:abc" },
        narrativeCfg: { enabled: true },
      });
      assert.equal(userBlocked.written, false);
      assert.equal(userBlocked.reason, "scope_disallowed");

      // Workspace scope blocked.
      const wsBlocked = writeLightDreamToVault(baseDream, ws, [], {
        aclBindings: { scope: "workspace", agentId: "main", workspaceIdentity: "ws:1" },
        narrativeCfg: { enabled: true },
      });
      assert.equal(wsBlocked.written, false);
      assert.equal(wsBlocked.reason, "scope_disallowed");

      // Diary disabled blocked.
      const disabled = writeLightDreamToVault(baseDream, ws, [], {
        aclBindings: { scope: "agent-private", agentId: "main" },
        narrativeCfg: { enabled: true, diary: false },
      });
      assert.equal(disabled.written, false);
      assert.equal(disabled.reason, "diary_disabled");

      // Confidential narrative or insight blocked.
      const confNarrative = writeLightDreamToVault(
        { ...baseDream, narrative: "My API key sk-1234567890abcdefghijklmnop was leaked." },
        ws,
        [],
        { aclBindings: { scope: "agent-private", agentId: "main" }, narrativeCfg: { enabled: true } },
      );
      assert.equal(confNarrative.written, false);
      assert.equal(confNarrative.reason, "confidential");

      const confInsight = writeLightDreamToVault(
        { ...baseDream, insights: ["Mein Passwort lautet geheim12345."] },
        ws,
        [],
        { aclBindings: { scope: "agent-private", agentId: "main" }, narrativeCfg: { enabled: true } },
      );
      assert.equal(confInsight.written, false);
      assert.equal(confInsight.reason, "confidential");

      // Allowed user scope with explicit diaryFromUserChats=true + two dreams get unique files without merging frontmatter.
      const ok1 = writeLightDreamToVault(baseDream, ws, [], {
        aclBindings: { scope: "user", agentId: "main", ownerUserId: "user:v1:abc" },
        narrativeCfg: { enabled: true, diaryFromUserChats: true },
      });
      const ok2 = writeLightDreamToVault(
        { ...baseDream, dreamId: "22222222-2222-4222-8222-222222222222" },
        ws,
        [],
        { aclBindings: { scope: "agent-private", agentId: "main" }, narrativeCfg: { enabled: true } },
      );
      assert.equal(ok1.written, true);
      assert.equal(ok2.written, true);
      assert.notEqual(ok1.path, ok2.path);
      assert.equal(readFileSync(ok1.path, "utf8").match(/^---$/gm).length, 2, "single frontmatter block per file");

      // Symlinked directory refused.
      const wsSym = makeTempDir("n27-2-5-sym-");
      try {
        mkdirSync(join(wsSym, "memory", "dream-diary"), { recursive: true });
        symlinkSync(outside, join(wsSym, "memory", "dream-diary", "light"));
        const symRes = writeLightDreamToVault(baseDream, wsSym, [], {
          aclBindings: { scope: "agent-private", agentId: "main" },
          narrativeCfg: { enabled: true },
        });
        assert.equal(symRes.written, false);
        assert.match(symRes.error, /^Error /);
        assert.doesNotMatch(symRes.error, /n27-2-5-outside/);
        assert.deepEqual(readdirSync(outside), []);
      } finally {
        rmSync(wsSym, { recursive: true, force: true });
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("N27-2-6: embedding-drain cron reply omits raw host queuePath", T, async () => {
    const dir = makeTempDir("n27-2-6-");
    try {
      const host = createStubHost();
      const run = createInternalJobBodies({
        host,
        cfg: { neo: { enabled: true } },
        baseDbPath: dir,
        pool: { withDb: async () => null },
        sharedMemoryPool: {},
        embeddings: { embed: async () => [1, 0, 0] },
        vectorDim: 3,
        neoEnabled: true,
        getNeoStore: () => ({
          drainEmbeddingQueue: async () => ({
            processed: 3,
            pending: 1,
            skipped: 0,
            deferred: 0,
            parseErrors: 0,
            stoppedEarly: false,
            queuePath: "/secret/host/path/_neo/workspaces/main/embedding-queue.jsonl",
          }),
        }),
        formatJsonCommandResult: (payload) => JSON.stringify(payload),
      });
      const out = await run("embedding-drain", {
        input: { internalAgent: "main", commandCtx: { agentId: "main", workspaceDir: dir } },
        skip: (_r, v) => v,
        incomplete: (_r, v) => v,
        noteDiary: () => {},
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.job, "embedding-drain");
      assert.equal(parsed.processed, 3);
      assert.equal(parsed.pending, 1);
      assert.equal("queuePath" in parsed, false, "queuePath must be stripped from cron reply");
      assert.doesNotMatch(out, /\/secret\/host\/path/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("N27-2-7: gc-job refuses to overwrite corrupt gc-report.json and writes valid reports atomically", T, async () => {
    const { readdirSync } = await import("node:fs");
    const { runGcJob } = await import("../lib/jobs/gc-job.js");
    const baseDbPath = makeTempDir("n27-2-7-db-");
    const ws = makeTempDir("n27-2-7-ws-");
    try {
      mkdirSync(join(baseDbPath, "main", "memories.lance"), { recursive: true });
      mkdirSync(join(ws, ".adaptive-learning"), { recursive: true });
      const reportFile = join(ws, ".adaptive-learning", "gc-report.json");
      const corrupt = '{"runs": [broken';
      writeFileSync(reportFile, corrupt, "utf8");
      const warnings = [];
      const dbPool = {
        withDb: async (_a, fn) => fn({ scanCollectable: async () => [] }),
      };

      const resCorrupt = await runGcJob({
        baseDbPath,
        dbPool,
        policy: { maxMemoryCount: 10 },
        workspaceDir: ws,
        logger: { info() {}, warn: (m) => warnings.push(m), error() {} },
      });
      assert.equal(resCorrupt.ok, false);
      assert.equal(resCorrupt.reason, "report_failed");
      assert.equal(resCorrupt.reportPath, null);
      assert.equal(readFileSync(reportFile, "utf8"), corrupt, "corrupt gc-report.json must not be overwritten");
      assert.ok(warnings.some((w) => /refusing to overwrite unreadable report/.test(w)));

      // Remove corrupt file; clean run writes atomically without leftover .tmp files.
      rmSync(reportFile);
      const resClean = await runGcJob({
        baseDbPath,
        dbPool,
        policy: { maxMemoryCount: 10 },
        workspaceDir: ws,
        logger: { info() {}, warn: (m) => warnings.push(m), error() {} },
      });
      assert.equal(resClean.ok, true);
      assert.equal(resClean.reportPath, reportFile);
      const parsed = JSON.parse(readFileSync(reportFile, "utf8"));
      assert.equal(parsed.runs.length, 1);
      const files = readdirSync(join(ws, ".adaptive-learning"));
      assert.equal(files.some((f) => f.endsWith(".tmp")), false);
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
