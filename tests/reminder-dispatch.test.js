import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import { runReminderDispatch } from "../lib/jobs/reminder-dispatch.js";
import { deliverReminderNudge } from "../lib/reminder-delivery.js";
import { addPendingReminder, readPendingReminders, clearPendingReminders } from "../lib/reminder-pending.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("reminder-dispatch", () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = makeTempDir("dispatch-");
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function mockDb(reminders = []) {
    let _data = [...reminders];
    return {
      init: async () => {},
      table: {
        query: () => mockDb(reminders).table,
        where: function() { return this; },
        limit: function() { return this; },
        toArray: async () => _data,
        update: async ({ where, values }) => {
          const idMatch = where.match(/id\s*=\s*'([^']+)'/);
          const targetId = idMatch ? idMatch[1] : null;
          _data = _data.map(row => (row.id === targetId ? { ...row, ...values } : row));
        },
      },
    };
  }

  it("dispatches due reminders to pending queue", async () => {
    const now = Date.now();
    const db = mockDb([
      { id: "11111111-1111-1111-1111-111111111111", memoryKind: "reminder", storedBy: "agent-1", workspaceKey: "ws-1", remindAt: now - 1000, reminderStatus: "scheduled" },
    ]);

    const result = await runReminderDispatch(db, "agent-1", {
      workspaceDir: tmpDir,
      workspaceKey: "ws-1",
      deliveryMode: "pending_only",
    });

    assert.strictEqual(result.skipped, false);
    assert.strictEqual(result.dispatched, 1);

    const pending = await readPendingReminders(tmpDir, "ws-1", "agent-1");
    assert.ok(pending.pending["11111111-1111-1111-1111-111111111111"], "reminder should be in pending queue");
  });

  it("is idempotent on retry", async () => {
    const now = Date.now();
    const db = mockDb([
      { id: "11111111-1111-1111-1111-111111111111", memoryKind: "reminder", storedBy: "agent-1", workspaceKey: "ws-1", remindAt: now - 1000, reminderStatus: "scheduled" },
    ]);

    await runReminderDispatch(db, "agent-1", { workspaceDir: tmpDir, workspaceKey: "ws-1", deliveryMode: "pending_only" });
    await runReminderDispatch(db, "agent-1", { workspaceDir: tmpDir, workspaceKey: "ws-1", deliveryMode: "pending_only" });

    const pending = await readPendingReminders(tmpDir, "ws-1", "agent-1");
    assert.strictEqual(Object.keys(pending.pending).length, 1, "should not duplicate");
  });

  it("respects rate limit on second run", async () => {
    const now = Date.now();
    const db = mockDb([]);

    await runReminderDispatch(db, "agent-1", { workspaceDir: tmpDir, workspaceKey: "ws-1", deliveryMode: "pending_only" });
    const result2 = await runReminderDispatch(db, "agent-1", { workspaceDir: tmpDir, workspaceKey: "ws-1", deliveryMode: "pending_only" });
    assert.strictEqual(result2.skipped, true);
    assert.strictEqual(result2.reason, "rate_limited");
  });

  it("cleans up stale locks using the dispatch lockStaleMs", async () => {
    const db = mockDb([]);
    const locksDir = join(tmpDir, "locks");
    mkdirSync(locksDir, { recursive: true });
    const lockPath = join(locksDir, "reminder-dispatch-agent-1.lock");
    writeFileSync(lockPath, "stale", "utf8");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);

    const result = await runReminderDispatch(db, "agent-1", {
      workspaceDir: tmpDir,
      workspaceKey: "ws-1",
      deliveryMode: "pending_only",
      lockStaleMs: 1,
    });

    assert.strictEqual(result.skipped, false);
    assert.strictEqual(existsSync(lockPath), false);
  });

  it("N19-2-4 waits for TimeoutError.settlement, skips rate-limit on migration_switching, and redacts status errors", async () => {
    const now = Date.now();
    const reminderId = "11111111-1111-4111-8111-111111111111";
    const row = {
      id: reminderId,
      memoryKind: "reminder",
      text: "Call doctor",
      storedBy: "agent-1",
      workspaceKey: "ws-1",
      remindAt: now - 1000,
      reminderStatus: "scheduled",
    };

    // 1) A late reservation must settle without guessing ownership and issuing a second write.
    const events = [];
    const gate = Promise.withResolvers();
    const started = Promise.withResolvers();
    const warnings = [];
    let updateCalls = 0;
    const timeoutDb = {
      init: async () => {},
      _assertWritable: () => {},
      _write: async (p) => p,
      table: {
        query() { return this; },
        where() { return this; },
        limit() { return this; },
        toArray: async () => [row],
        update: async () => {
          updateCalls += 1;
          if (updateCalls === 1) {
            events.push("first:start");
            started.resolve();
            throw new TimeoutError("MemoryDB.reminder.pending", 25_000, gate.promise.then(() => { events.push("first:settled"); }));
          }
          events.push("second:start");
          throw new Error("secret path /home/alice/reminders.db");
        },
      },
    };
    const dispatchPromise = runReminderDispatch(timeoutDb, "agent-1", {
      workspaceDir: tmpDir,
      workspaceKey: "ws-1",
      deliveryMode: "pending_only",
      logger: { info() {}, warn: (m) => warnings.push(String(m)) },
    });
    await started.promise;
    await new Promise((r) => setImmediate(r));
    assert.deepStrictEqual(events, ["first:start"], "fallback update must not start before first update settles");
    gate.resolve();
    const res1 = await dispatchPromise;
    assert.strictEqual(res1.failed, 1);
    assert.deepStrictEqual(events, ["first:start", "first:settled"]);
    assert.ok(warnings.every((w) => !w.includes("/home/alice/reminders.db")), "statusErr must be redacted");

    // 2) migration_switching aborts without fallback update and does not consume rate limit
    const tmpDir2 = makeTempDir("dispatch-mig-");
    try {
      let migUpdates = 0;
      const migDb = {
        init: async () => {},
        _assertWritable: () => {
          const e = new Error("migration switching");
          e.code = "migration_switching";
          throw e;
        },
        _write: async (p) => p,
        table: {
          query() { return this; },
          where() { return this; },
          limit() { return this; },
          toArray: async () => [row],
          update: async () => { migUpdates += 1; },
        },
      };
      const migRes = await runReminderDispatch(migDb, "agent-1", {
        workspaceDir: tmpDir2,
        workspaceKey: "ws-1",
        deliveryMode: "pending_only",
        logger: { info() {}, warn() {} },
      });
      assert.strictEqual(migRes.failed, 1);
      assert.strictEqual(migUpdates, 0);
      // Immediate retry must NOT be rate-limited
      const retryRes = await runReminderDispatch(mockDb([row]), "agent-1", {
        workspaceDir: tmpDir2,
        workspaceKey: "ws-1",
        deliveryMode: "pending_only",
        logger: { info() {}, warn() {} },
      });
      assert.strictEqual(retryRes.skipped, false);
      assert.strictEqual(retryRes.dispatched, 1);
    } finally {
      rmSync(tmpDir2, { recursive: true, force: true });
    }

    // 3) deliverReminderNudge waits for TimeoutError.settlement inside withWriteDb
    let leaseOpen = false;
    let settledInsideLease = false;
    const nudgeGate = Promise.withResolvers();
    const dmSession = "agent:agent-1:telegram:default:direct:42";
    const nudgeRow = {
      ...row,
      status: "active",
      scope: "agent-private",
      sessionKey: dmSession,
      reminderStatus: "pending",
    };
    const nudgeDb = {
      init: async () => {},
      _assertWritable: () => {},
      _write: async (p) => p,
      table: {
        query() { return this; },
        where() { return this; },
        limit() { return this; },
        toArray: async () => [nudgeRow],
        update: async () => {
          setImmediate(() => nudgeGate.resolve());
          throw new TimeoutError("MemoryDB.reminder.presented", 25_000, nudgeGate.promise.then(() => { settledInsideLease = leaseOpen; }));
        },
      },
    };
    await addPendingReminder(tmpDir, "ws-1", "agent-1", nudgeRow);
    await deliverReminderNudge(nudgeDb, {
      agentId: "agent-1",
      workspaceDir: tmpDir,
      workspaceKey: "ws-1",
      hasInbound: true,
      hookCtx: { sessionKey: dmSession, chatKind: "private" },
      memoryCtx: { sessionKey: dmSession, chatKind: "private", userPrincipal: "user:v1:42" },
      withWriteDb: async (fn) => {
        leaseOpen = true;
        try { return await fn(nudgeDb); } finally { leaseOpen = false; }
      },
      logger: { info() {}, warn() {}, debug() {} },
    });
    assert.strictEqual(settledInsideLease, true, "presentReminder timeout must settle before withWriteDb releases");
  });
});

it("N29-2-2 only a confirmed presentation can rescue a late reminder", async () => {
  const { presentReminder } = await import("../lib/reminder-store.js");
  for (const [label, rowsUpdated] of [["present", 1], ["present", 0], ["query", 1]]) {
    const db = { table: { update() {
      throw new TimeoutError("MemoryDB.reminder." + label, 1, Promise.resolve({ rowsUpdated }));
    } } };
    const pending = presentReminder(db, "11111111-1111-4111-8111-111111111111", "pending");
    if (label === "present" && rowsUpdated === 1) assert.equal(await pending, true);
    else await assert.rejects(pending, TimeoutError);
  }
});

it("N29-2-4/5 dispatch checks capability, honors negative receipts and previews without effects", async t => {
  let sends = 0, writes = 0;
  const db = { table: {
    query() { return this; }, where() { return this; }, limit() { return this; },
    async toArray() { return [{ id: "11111111-1111-4111-8111-111111111111", text: "private", remindAt: 1 }]; },
    async update() { writes++; return { rowsUpdated: 1 }; },
  } };
  const send = async () => { sends++; return { ok: false, status: 400 }; };
  t.mock.method(globalThis, "fetch", send);
  const run = opts => runReminderDispatch(db, "main", {
    workspaceDir: makeTempDir("dispatch-"), workspaceKey: "ws", deliveryMode: "host_callback", ...opts,
  });
  assert.equal((await run({})).reason, "delivery_unavailable");
  for (const opts of [{ callApi: send }, { deliveryMode: "webhook", webhookUrl: "https://example.invalid" }]) {
    const before = [sends, writes];
    assert.equal((await run({ ...opts, dryRun: true })).planned, 1);
    assert.deepEqual([sends, writes], before);
    const result = await run(opts);
    assert.equal(result.failed, 1);
    assert.equal(result.dispatched, 0);
    assert.equal(sends, before[0] + 1);
    assert.equal(writes, before[1] + 3); // reserve, begin delivery, record rejection
    assert.ok(!JSON.stringify(result).includes("private"));
  }
});
