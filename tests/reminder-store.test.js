import { describe, it } from "node:test";
import assert from "node:assert";
import { saveReminder, listDueReminders, acknowledgeReminder, cancelReminder, presentReminder, reservePendingReminder } from "../lib/reminder-store.js";

// Realistischer Mock mit where-Filterung
describe("reminder-store", () => {
  function mockDb(initial = []) {
    let _data = [...initial];

    function makeQueryBuilder() {
      let _filter = null;
      let _limit = null;

      function splitTopLevel(expr, operator) {
        const parts = [];
        let depth = 0;
        let start = 0;
        const token = ` ${operator} `;
        const upper = expr.toUpperCase();
        for (let i = 0; i < expr.length; i++) {
          if (expr[i] === "(") depth++;
          if (expr[i] === ")") depth--;
          if (depth === 0 && upper.slice(i, i + token.length) === token) {
            parts.push(expr.slice(start, i));
            start = i + token.length;
            i += token.length - 1;
          }
        }
        parts.push(expr.slice(start));
        return parts;
      }

      function stripParens(expr) {
        let out = expr.trim();
        while (out.startsWith("(") && out.endsWith(")")) {
          let depth = 0;
          let wraps = true;
          for (let i = 0; i < out.length; i++) {
            if (out[i] === "(") depth++;
            if (out[i] === ")") depth--;
            if (depth === 0 && i < out.length - 1) {
              wraps = false;
              break;
            }
          }
          if (!wraps) break;
          out = out.slice(1, -1).trim();
        }
        return out;
      }

      function parseExpr(expr) {
        return (row) => {
          function evalPart(part) {
            part = stripParens(part);
            const orParts = splitTopLevel(part, "OR");
            if (orParts.length > 1) return orParts.some(evalPart);
            const andParts = splitTopLevel(part, "AND");
            if (andParts.length > 1) return andParts.every(evalPart);

            const nullMatch = /^(\w+) IS (NOT )?NULL$/i.exec(part);
            if (nullMatch) return (row[nullMatch[1]] == null) !== Boolean(nullMatch[2]);

            const excluded = /^(\w+) NOT IN \(([^)]+)\)$/i.exec(part);
            if (excluded) return !excluded[2].split(",").map(s => s.trim().slice(1, -1)).includes(row[excluded[1]]);
            // IN clause
            const inMatch = part.match(/(\w+)\s+IN\s+\(([^)]+)\)/i);
            if (inMatch) {
              const col = inMatch[1];
              const vals = inMatch[2].split(",").map(s => s.trim().replace(/^'|'$/g, ""));
              return vals.includes(String(row[col]));
            }
            // <= comparison
            const leMatch = part.match(/(\w+)\s*<=\s*(.+)/);
            if (leMatch) {
              const col = leMatch[1];
              const val = parseFloat(leMatch[2]);
              return (row[col] ?? 0) <= val;
            }
            // > comparison
            const gtMatch = part.match(/(\w+)\s*>(\s*\d+)/);
            if (gtMatch) {
              const col = gtMatch[1];
              const val = parseFloat(gtMatch[2]);
              return (row[col] ?? 0) > val;
            }
            // Equality
            const eqMatch = part.match(/(\w+)\s*=\s*(.+)/);
            if (eqMatch) {
              const col = eqMatch[1];
              let val = eqMatch[2].trim();
              if (val.startsWith("'") && val.endsWith("'")) val = val.slice(1, -1);
              return String(row[col]) === val;
            }
            return true;
          }
          return evalPart(expr);
        };
      }

      return {
        where(expr) {
          _filter = parseExpr(expr);
          return this;
        },
        limit(n) {
          _limit = n;
          return this;
        },
        async toArray() {
          let results = _data;
          if (_filter) results = results.filter(_filter);
          if (_limit) results = results.slice(0, _limit);
          return results;
        },
      };
    }

    return {
      table: {
        add: async (items) => { _data.push(...items); },
        query: () => makeQueryBuilder(),
        update: async ({ where: _where, values }) => {
          const idMatch = _where.match(/id\s*=\s*'([^']+)'/);
          const targetId = idMatch ? idMatch[1] : null;
          _data = _data.map(row => {
            if (targetId && row.id === targetId) return { ...row, ...values };
            return row;
          });
        },
      },
      store: async (raw) => {
        _data.push(raw);
        return raw;
      },
      embeddings: { embedQuery: async () => new Array(384).fill(0.1) },
    };
  }

  it("saves reminder with full defaults", async () => {
    const db = mockDb();
    const now = Date.now();
    const r = await saveReminder(db, {
      text: "Check PR",
      remindAt: now + 60000,
      agentId: "agent-1",
      workspaceKey: "ws-1",
    });
    assert.strictEqual(r.memoryKind, "reminder");
    assert.strictEqual(r.reminderStatus, "scheduled");
    assert.strictEqual(r.remindAt, now + 60000);
    assert.strictEqual(r.storedBy, "agent-1");
    assert.strictEqual(r.workspaceKey, "ws-1");
    assert.ok(r.reminderKey, "has reminderKey");
    assert.strictEqual(r.status, "active");
    assert.strictEqual(r.versionNumber, 1);
  });

  // Regression: saveReminder nahm `source` entgegen, schrieb es aber nie in die
  // Zeile. Reminder liessen sich dadurch nicht ihrem Urheber zuordnen.
  it("persists the source that produced the reminder", async () => {
    const db = mockDb();
    const r = await saveReminder(db, {
      text: "Kuchen aus dem Ofen nehmen",
      remindAt: Date.now() + 60000,
      agentId: "agent-1",
      workspaceKey: "ws-1",
      source: "user",
    });
    assert.strictEqual(r.source, "user");
  });

  it("defaults source to \"user\" when not given", async () => {
    const db = mockDb();
    const r = await saveReminder(db, {
      text: "x", remindAt: Date.now() + 1000, agentId: "a", workspaceKey: "w",
    });
    assert.strictEqual(r.source, "user");
  });

  it("lists due reminders filtered by workspace+agent", async () => {
    const now = Date.now();
    const db = mockDb([
      { id: "11111111-1111-1111-1111-111111111111", memoryKind: "reminder", storedBy: "agent-1", workspaceKey: "ws-1", remindAt: now - 1000, reminderStatus: "scheduled" },
      { id: "22222222-2222-2222-2222-222222222222", memoryKind: "reminder", storedBy: "agent-1", workspaceKey: "ws-1", remindAt: now + 60000, reminderStatus: "scheduled" },
      { id: "33333333-3333-3333-3333-333333333333", memoryKind: "memory", storedBy: "agent-1", workspaceKey: "ws-1" },
      { id: "44444444-4444-4444-4444-444444444444", memoryKind: "reminder", storedBy: "agent-2", workspaceKey: "ws-1", remindAt: now - 1000, reminderStatus: "scheduled" },
      { id: "55555555-5555-5555-5555-555555555555", memoryKind: "reminder", storedBy: "agent-1", workspaceKey: "ws-2", remindAt: now - 1000, reminderStatus: "scheduled" },
    ]);
    const due = await listDueReminders(db, "agent-1", "ws-1", now);
    assert.strictEqual(due.length, 1);
    assert.strictEqual(due[0].id, "11111111-1111-1111-1111-111111111111");
  });

  it("lists failed reminders once their retry attempt is due", async () => {
    const now = Date.now();
    const db = mockDb([
      { id: "11111111-1111-1111-1111-111111111111", memoryKind: "reminder", storedBy: "agent-1", workspaceKey: "ws-1", remindAt: now - 60_000, reminderStatus: "failed", dispatchedAt: -3, nextDispatchAttemptAt: now - 1000 },
      { id: "22222222-2222-2222-2222-222222222222", memoryKind: "reminder", storedBy: "agent-1", workspaceKey: "ws-1", remindAt: now - 60_000, reminderStatus: "failed", dispatchedAt: -3, nextDispatchAttemptAt: now + 60_000 },
      { id: "33333333-3333-3333-3333-333333333333", memoryKind: "reminder", storedBy: "agent-1", workspaceKey: "ws-1", remindAt: now - 60_000, reminderStatus: "failed", dispatchedAt: -3, nextDispatchAttemptAt: 0 },
    ]);

    const due = await listDueReminders(db, "agent-1", "ws-1", now);

    assert.deepStrictEqual(due.map((r) => r.id), ["11111111-1111-1111-1111-111111111111"]);
  });

  it("returns an existing active reminder instead of storing duplicate reminderKey rows", async () => {
    const db = mockDb();
    const remindAt = Date.now() + 60_000;
    const opts = {
      text: "Check PR",
      remindAt,
      agentId: "agent-1",
      workspaceKey: "ws-1",
    };

    const first = await saveReminder(db, opts);
    const second = await saveReminder(db, opts);
    const rows = await db.table.query().toArray();

    assert.strictEqual(second.id, first.id);
    assert.strictEqual(rows.length, 1);
  });

  it("N47-2-6 cancelled reminders do not hide an active duplicate after twenty matches", async () => {
    const opts = { text: "Check PR", remindAt: Date.now() + 60000, agentId: "agent-1", workspaceKey: "ws-1" };
    const active = await saveReminder(mockDb(), opts);
    const db = mockDb([...Array.from({ length: 20 }, (_, i) => ({ ...active, id: String(i), reminderStatus: "cancelled" })), active]);
    assert.equal((await saveReminder(db, opts)).id, active.id);
  });

  it("acknowledge sets status and timestamp", async () => {
    const db = mockDb([{ id: "11111111-1111-1111-1111-111111111111", memoryKind: "reminder", reminderStatus: "scheduled" }]);
    await acknowledgeReminder(db, "11111111-1111-1111-1111-111111111111");
    const rows = await db.table.query().toArray();
    assert.strictEqual(rows[0].reminderStatus, "acknowledged");
    assert.ok(rows[0].acknowledgedAt > 0);
  });

  it("present sets presented status", async () => {
    const db = mockDb([{ id: "11111111-1111-1111-1111-111111111111", memoryKind: "reminder", reminderStatus: "scheduled" }]);
    await presentReminder(db, "11111111-1111-1111-1111-111111111111");
    const rows = await db.table.query().toArray();
    assert.strictEqual(rows[0].reminderStatus, "presented");
    assert.ok(rows[0].remindedAt > 0);
  });

  it("mark pending records local ownership and increments count", async () => {
    const row = { id: "11111111-1111-1111-1111-111111111111", memoryKind: "reminder", reminderStatus: "scheduled", dispatchCount: 0 };
    const db = mockDb([row]);
    await reservePendingReminder(db, row);
    const rows = await db.table.query().toArray();
    assert.strictEqual(rows[0].reminderStatus, "pending");
    assert.equal(rows[0].dispatchedAt, -4);
    assert.strictEqual(rows[0].dispatchCount, 1);
  });

  it("cancel sets cancelled status", async () => {
    const db = mockDb([{ id: "11111111-1111-1111-1111-111111111111", memoryKind: "reminder", reminderStatus: "scheduled" }]);
    await cancelReminder(db, "11111111-1111-1111-1111-111111111111");
    const rows = await db.table.query().toArray();
    assert.strictEqual(rows[0].reminderStatus, "cancelled");
    assert.ok(rows[0].cancelledAt > 0);
  });
});

for (const question of [true, false]) it((question ? "N50-2-1" : "N50-2-13") + " only accepts a confirmed late transition", async () => {
  const { TimeoutError } = await import("../lib/with-timeout.js");
  const { resolveReminderQuestion, finishTelegramDispatch } = await import("../lib/reminder-store.js");
  const row = { id: "11111111-1111-4111-8111-111111111111", storedBy: "agent", workspaceKey: "ws",
    sessionKey: "dm", reminderKey: "key", remindAt: 9000, count: 1, timestamp: 1000, route: "origin = 'dm'" };
  const expected = question ? "MemoryDB.reminder.resolveQuestion" : "MemoryDB.reminder.finishTelegram";
  const run = (rowsUpdated, name = expected) => {
    const db = { table: { update: async () => ({ rowsUpdated }) }, _write(op, label) {
      assert.equal(label, expected);
      throw new TimeoutError(name, 1, op);
    } };
    return question ? resolveReminderQuestion(db, row, { now: 1000, remindAt: 9000 })
      : finishTelegramDispatch(db, row, { sent: false, now: 1000 });
  };
  assert.equal(await run(1), question ? true : 121000);
  for (const n of [0, 2]) assert.equal(await run(n), question ? false : 0);
  await assert.rejects(run(1, "other"), TimeoutError);
});
