/**
 * tests/n23-2-storage-and-jobs.test.js — regression tests for Review Round 23 Area 2 (N23-2-1..N23-2-7).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runReminderDispatch } from "../lib/jobs/reminder-dispatch.js";
import { summarizeJobResultForLog, summarizeReminderResultForLog } from "../lib/log-redact.js";
import { applyConflictViaSafeUpdate } from "../lib/jobs/apply-conflict-resolution.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { correctCard } from "../lib/telegram-commands/memory-edit.js";
import { applyDailyDecayBatch } from "../lib/jobs/memory-dynamics-maintenance.js";
import { runClassifier as runCriticalClassifier } from "../lib/jobs/critical-classifier.js";
import { expireStaleCriticals } from "../lib/jobs/auto-accept-stale-criticals.js";
import { runGcJob } from "../lib/jobs/gc-job.js";
import { buildEdgesForSession } from "../lib/memory-graph.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { migrateRunStateCompletions } from "../engine/jobs/run-state-migration.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const readSrc = (rel) => readFileSync(join(ROOT, rel), "utf8");

describe("N23-2-1: reminder-dispatch handles BigInt remindAt and never emits plaintext in cron JSON", () => {
  it("coerces BigInt remindAt in webhook and pending_only modes and summarizes without plaintext", async (t) => {
    const dir = makeTempDir("n23-2-1-rem-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const secretText = "SECRET_REMINDER_CONTENT_N23_2_1";
    const dueAt = BigInt(Date.now() - 5_000);
    const id = "11111111-1111-4111-8111-111111111121";
    const rows = [{
      id,
      text: secretText,
      memoryKind: "reminder",
      storedBy: "agent-1",
      workspaceKey: "ws-1",
      remindAt: dueAt,
      reminderStatus: "scheduled",
    }];

    const db = {
      init: async () => {},
      table: {
        query() { return this; },
        where() { return this; },
        limit() { return this; },
        toArray: async () => rows,
        update: async () => ({ rowsUpdated: 1 }),
      },
    };

    const postedBodies = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      postedBodies.push(init?.body);
      return { ok: true, status: 200 };
    };
    t.after(() => { globalThis.fetch = origFetch; });

    const res = await runReminderDispatch(db, "agent-1", {
      workspaceDir: dir,
      workspaceKey: "ws-1",
      deliveryMode: "webhook",
      webhookUrl: "https://example.invalid/hook",
      logger: { info() {}, warn() {} },
    });

    assert.equal(res.skipped, false);
    assert.equal(res.dispatched, 1);
    assert.equal(res.failed, 0);
    assert.equal(typeof res.details[0].remindAt, "number");
    assert.equal(res.details[0].remindAt, Number(dueAt));
    assert.equal(postedBodies.length, 1);
    const parsedBody = JSON.parse(postedBodies[0]);
    assert.equal(parsedBody.reminder.remindAt, Number(dueAt));

    // summarizeReminderResultForLog handles BigInt directly and removes plaintext text
    const safeFromRaw = summarizeReminderResultForLog({
      dispatched: 1,
      details: [{ id, text: secretText, remindAt: dueAt, deliveryOk: true }],
    });
    const serialized = JSON.stringify(safeFromRaw);
    assert.ok(!serialized.includes(secretText));
    assert.equal(safeFromRaw.details[0].remindAt, Number(dueAt));
    assert.equal(safeFromRaw.details[0].textLen, secretText.length);

    // summarizeJobResultForLog handles BigInt without crashing
    assert.equal(JSON.stringify(summarizeJobResultForLog({ count: 42n })), '{"count":42}');

    // Callsite check: internal-job-bodies passes safe summary (not raw result) to formatJsonCommandResult
    const jobBodies = readSrc("engine/jobs/internal-job-bodies.js");
    const block = jobBodies.slice(jobBodies.indexOf('subKey === "reminder-dispatch"'), jobBodies.indexOf('subKey === "episodes-rebuild"'));
    assert.match(block, /const safeReminderResult = summarizeReminderResultForLog\(result\)/);
    assert.match(block, /formatJsonCommandResult\(\{\s*job:\s*"reminder-dispatch",\s*\.\.\.safeReminderResult\s*\}\)/);
  });
});

describe("N23-2-2: applyConflictViaSafeUpdate waits for TimeoutError.settlement and redacts error reasons", () => {
  it("awaits TimeoutError.settlement before returning and redacts unexpected errors", async () => {
    const id = "22222222-2222-4222-8222-222222222222";
    const gate = Promise.withResolvers();
    let settled = false;
    const secret = "SECRET_CONFLICT_PATH_/tmp/private.db";
    const db = {
      async getById() {
        throw new TimeoutError("MemoryDB.getById", 10, gate.promise.then(() => { settled = true; }));
      },
      async store() {},
      async update() {},
    };

    let done = false;
    const pending = applyConflictViaSafeUpdate(db, { existingMemoryId: id, mergedText: "merged", vector: [1, 0] }, { confirm: true })
      .then((r) => { done = true; return r; });
    await new Promise((r) => setImmediate(r));
    assert.equal(done, false, "must wait for TimeoutError.settlement before resolving");
    gate.resolve();
    const res = await pending;
    assert.equal(settled, true);
    assert.equal(res.ok, false);
    assert.match(res.reason, /^TimeoutError code=ETIMEOUT textLen=\d+ sha=[0-9a-f]{12}$/);

    // Unexpected error reason is redacted
    const errDb = {
      async getById() { throw new Error(`boom ${secret}`); },
    };
    const res2 = await applyConflictViaSafeUpdate(errDb, { existingMemoryId: id, mergedText: "merged", vector: [1, 0] }, { confirm: true });
    assert.equal(res2.ok, false);
    assert.ok(!res2.reason.includes(secret), res2.reason);
    assert.match(res2.reason, /^Error textLen=\d+ sha=[0-9a-f]{12}$/);
  });
});

describe("N23-2-3: db-adapter shutdown drains settlements; correctCard and /mf wait on getCard timeout", () => {
  it("shutdown waits for timed-out optimizeTable, timedRead, and fragmentCount settlements", async () => {
    const base = makeTempDir("n23-2-3-adapt-");
    const optGate = Promise.withResolvers();
    const readGate = Promise.withResolvers();
    const fragGate = Promise.withResolvers();
    const settled = { opt: false, read: false, frag: false };

    const mockTable = {
      query() { return this; },
      where() { return this; },
      limit() { return this; },
      toArray: () => readGate.promise.then(() => { settled.read = true; return []; }),
      stats: () => fragGate.promise.then(() => { settled.frag = true; return { fragmentStats: { numFragments: 1 } }; }),
      optimize: () => optGate.promise.then(() => { settled.opt = true; return {}; }),
    };

    const adapter = createDbAdapter({
      basePath: base,
      readTimeoutMs: 15,
      writeTimeoutMs: 15,
      getTable: async () => mockTable,
      logger: { info() {}, warn() {} },
    });

    // Trigger timedRead timeout (getCard)
    await assert.rejects(() => adapter.getCard("main", "33333333-3333-4333-8333-333333333333"), TimeoutError);
    // Trigger optimizeTable timeout
    const optPromise = adapter.optimizeTable("main", { timeoutMs: 10_000, crossProcessLock: false }).catch(() => null);
    // Trigger fragmentCount (stays pending until fragGate resolves)
    const fragPromise = adapter.fragmentCount("main");
    await new Promise((r) => setTimeout(r, 20));

    let shutdownDone = false;
    const shutdownPromise = adapter.shutdown().then(() => { shutdownDone = true; });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(shutdownDone, false, "shutdown must wait while active ops/optimize are still unsettled");

    readGate.resolve();
    fragGate.resolve();
    optGate.resolve();
    await Promise.all([optPromise, fragPromise, shutdownPromise]);
    assert.deepEqual(settled, { opt: true, read: true, frag: true });
    rmSync(base, { recursive: true, force: true });
  });

  it("correctCard awaits getCard TimeoutError.settlement before returning", async () => {
    const gate = Promise.withResolvers();
    let settled = false;
    const db = {
      async getCard() {
        throw new TimeoutError("db-adapter.getCard", 10, gate.promise.then(() => { settled = true; }));
      },
    };
    let done = false;
    const pending = correctCard(db, "main", "44444444-4444-4444-8444-444444444444", "new content", {
      logger: { warn() {}, info() {} },
    }).then((r) => { done = true; return r; });
    await new Promise((r) => setImmediate(r));
    assert.equal(done, false, "correctCard must wait for getCard TimeoutError.settlement");
    gate.resolve();
    const res = await pending;
    assert.equal(settled, true);
    assert.equal(res.ok, false);
    assert.equal(res.code, "storage");
  });

  it("/mf command waits for getCard TimeoutError.settlement", () => {
    const src = readSrc("adapter/openclaw/register-commands.js");
    const idx = src.indexOf("const runMemoryFeedbackCommand");
    const slice = src.slice(idx, src.indexOf("\n  };", idx));
    assert.match(slice, /waitForTimeoutSettlement\(err\)/);
  });
});

describe("N23-2-4: internal job results and db-adapter errors are redacted and omit SQL/paths", () => {
  it("applyDailyDecayBatch omits raw SQL where clause", async () => {
    const db = {
      table: {
        schema: async () => ({ fields: [{ name: "id" }, { name: "status" }, { name: "memoryStrength" }, { name: "lastDynamicsAt" }, { name: "ownerUserId" }, { name: "workspaceId" }, { name: "scope" }, { name: "agentId" }, { name: "storedBy" }, { name: "neverForget" }, { name: "memoryClass" }, { name: "halfLifeDays" }] }),
        query() { return this; },
        where() { return this; },
        select() { return this; },
        limit() { return this; },
        toArray: async () => [],
        update: async () => {},
      },
    };
    const res = await applyDailyDecayBatch(db, {
      partition: { scope: "workspace", workspaceIdentity: "workspace-dir:v1:/secret/home/ws" },
      logger: { info() {}, warn() {} },
    });
    assert.equal("where" in res, false, "applyDailyDecayBatch must not expose SQL where clause");
  });

  it("critical-classifier, auto-accept-stale, gc-job, and db-adapter redact error fields", async (t) => {
    const secret = "SECRET_DB_ERROR_/root/private/vault";
    const clsRes = await runCriticalClassifier(
      { findRecentUnclassified: async () => { throw new Error(secret); } },
      "main",
      { model: { complete: async () => ({ text: "fakt" }) }, logger: { warn() {}, info() {} } },
    );
    assert.ok(!clsRes.error.includes(secret), clsRes.error);

    const staleRes = await expireStaleCriticals(
      { findUnconfirmedCritical: async () => { throw new Error(secret); } },
      "main",
      { logger: { warn() {}, info() {} } },
    );
    assert.ok(!staleRes.error.includes(secret), staleRes.error);

    const dir = makeTempDir("n23-2-4-gc-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "main", "memories.lance"), { recursive: true });
    writeFileSync(join(dir, "main", "memories.lance", "data.bin"), "x".repeat(64));
    const gcRes = await runGcJob({
      baseDbPath: dir,
      dbPool: { withDb: async () => { throw new Error(secret); } },
      policy: { maxDbSizeMb: 0 },
      logger: { warn() {}, info() {} },
    });
    assert.equal(gcRes.agents.length, 1);
    assert.ok(!gcRes.agents[0].error.includes(secret), gcRes.agents[0].error);

    const adapter = createDbAdapter({
      basePath: dir,
      getTable: async () => ({
        optimize: async () => { throw new Error(secret); },
        stats: async () => null,
      }),
      logger: { warn() {}, info() {} },
    });
    const optRes = await adapter.optimizeTable("main", { crossProcessLock: false });
    assert.equal(optRes.ok, false);
    assert.ok(!optRes.reason.includes(secret), optRes.reason);
  });
});

describe("N23-2-5: lib/wiki-command.js uses NULL-safe epistemicStatus SQL filter", () => {
  it("keeps rows with epistemicStatus IS NULL visible in searchByKind", () => {
    const src = readSrc("lib/wiki-command.js");
    assert.match(src, /\(epistemicStatus IS NULL OR epistemicStatus != 'invalidated'\)/);
    assert.doesNotMatch(src, /AND epistemicStatus != 'invalidated'/);
  });
});

describe("N23-2-6: MemoryDB.getRecentForGraph selects sessionKey; toGraphTimestampMs rejects null/0/boolean", () => {
  it("getRecentForGraph includes sessionKey in select() when fields omits it", async () => {
    const selectedCols = [];
    const db = new MemoryDB("/tmp/unused-n23-2-6", 4);
    db.init = async () => {};
    db.schemaFieldNames = new Set(["id", "createdAt", "text", "sessionKey", "sourceTurnId", "type", "confirmed", "status", "epistemicStatus", "vector"]);
    const rows = [
      { id: "m1", createdAt: BigInt(Date.now()), text: "same session", sessionKey: "agent:main:telegram:default:direct:42", status: "active" },
      { id: "m2", createdAt: BigInt(Date.now()), text: "other session", sessionKey: "agent:main:telegram:default:direct:99", status: "active" },
    ];
    db.table = {
      query() { return this; },
      where() { return this; },
      select(cols) { selectedCols.push(...cols); return this; },
      limit() { return this; },
      toArray: async () => rows,
    };

    const result = await db.getRecentForGraph({
      limit: 2,
      sessionId: "agent:main:telegram:default:direct:42",
      fields: ["id", "text", "createdAt"],
      includeGlobalRecent: false,
    });
    assert.ok(selectedCols.includes("sessionKey"), `expected sessionKey in select(), got ${JSON.stringify(selectedCols)}`);
    assert.equal(result.length, 1);
    assert.equal(result[0].id, "m1");
  });

  it("buildEdgesForSession never creates temporal edges for null, 0, 0n, empty string, or boolean createdAt", async () => {
    const badTimestamps = [null, undefined, 0, 0n, "", false, true];
    for (const ts of badTimestamps) {
      const a = { id: "a", sessionKey: "s1", createdAt: ts, text: "a", entities: [], topics: [] };
      const b = { id: "b", sessionKey: "s1", createdAt: ts, text: "b", entities: [], topics: [] };
      const edges = await buildEdgesForSession([a], [b]);
      const temporal = edges.filter((e) => e.type === "temporal");
      assert.equal(temporal.length, 0, `unexpected temporal edge for createdAt=${String(ts)}`);
    }

    const now = BigInt(Date.now());
    const valid = await buildEdgesForSession(
      [{ id: "a", sessionKey: "s1", createdAt: now, text: "a", entities: [], topics: [] }],
      [{ id: "b", sessionKey: "s1", createdAt: now - 60_000n, text: "b", entities: [], topics: [] }],
    );
    assert.equal(valid.filter((e) => e.type === "temporal").length, 1);
  });
});

describe("N23-2-7: run-state-migration redacts filesystem paths from warnings", () => {
  it("logs shortHash(path) instead of full path on corrupt or non-object JSON", (t) => {
    const dir = makeTempDir("n23-2-7-runstate-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const runsPath = join(dir, "secret-agent-workspace-run-state.json");
    writeFileSync(runsPath, "{ broken json", "utf8");
    const warnings = [];
    const res1 = migrateRunStateCompletions({
      store: { paths: { runs: runsPath }, writeRunState() {} },
      agentId: "main",
      appendRow() {},
      clock: () => Date.now(),
      logger: { warn: (m) => warnings.push(String(m)) },
    });
    assert.equal(res1.status, "corrupt");

    writeFileSync(runsPath, "[]", "utf8");
    const res2 = migrateRunStateCompletions({
      store: { paths: { runs: runsPath }, writeRunState() {} },
      agentId: "main",
      appendRow() {},
      clock: () => Date.now(),
      logger: { warn: (m) => warnings.push(String(m)) },
    });
    assert.equal(res2.status, "corrupt");
    assert.equal(warnings.length, 2);
    for (const w of warnings) {
      assert.ok(!w.includes(dir), `raw path leaked in warning: ${w}`);
      assert.match(w, /run-state\([0-9a-f]{12}\)/);
    }
  });
});
