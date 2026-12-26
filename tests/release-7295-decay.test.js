import { test } from "node:test";
import assert from "node:assert/strict";
import * as lancedb from "@lancedb/lancedb";
import { applyDailyDecayBatch } from "../lib/jobs/memory-dynamics-maintenance.js";
import { computeDecayedStrength } from "../lib/memory-dynamics.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DAY = 86_400_000;
const now = 200 * DAY;
const uuid = (n) => String(n).padStart(8, "0") + "-1111-4111-8111-111111111111";

test("R-10-0 the number of decay statements does not follow the number of memories", async () => {
  const rows = Array.from({ length: 5_000 }, (_, i) => ({
    id: uuid(i), memoryStrength: 0.02 + (i % 90) / 100, halfLifeDays: 1 + (i % 600) / 7,
    lastDynamicsAt: now - DAY - i, lastStrengthenedAt: 0, createdAt: now - 90 * DAY,
  }));
  const table = await (await lancedb.connect(makeTempDir("decay-scale-"))).createTable("memories", rows);
  let updates = 0;
  const counted = { schema: () => table.schema(), query: () => table.query(), update: (spec) => { updates++; return table.update(spec); } };
  const result = await applyDailyDecayBatch({ table: counted }, { now });
  assert.equal(result.decayed, rows.length);
  assert.ok(updates <= 2, `${updates} statements, each of them scans the whole table`);
  const before = new Map(rows.map((row) => [row.id, row]));
  for (const row of await table.query().toArray()) {
    assert.equal(Number(row.lastDynamicsAt), now);
    assert.ok(Math.abs(row.memoryStrength - computeDecayedStrength(before.get(row.id), now)) < 1e-9, row.id);
  }
});

test("R-10-0 a memory changed after the snapshot keeps the change", async () => {
  const base = { memoryStrength: 0.8, halfLifeDays: 30, lastDynamicsAt: now - 30 * DAY, lastStrengthenedAt: 0, createdAt: now - 90 * DAY };
  const rows = [
    { ...base, id: uuid(1) }, { ...base, id: uuid(2) }, { ...base, id: uuid(3) },
    { ...base, id: uuid(4), lastStrengthenedAt: null, halfLifeDays: null },
    // Not eligible, and not a number: must not fail the statement for the others.
    { ...base, id: "legacy", halfLifeDays: NaN, createdAt: NaN },
  ];
  const table = await (await lancedb.connect(makeTempDir("decay-race-"))).createTable("memories", rows);
  const racing = {
    schema: () => table.schema(), query: () => table.query(),
    async update(spec) {
      // Reinforced just before this run began, committed only after its snapshot.
      await table.update({ where: `id = '${uuid(1)}'`, values: { memoryStrength: 0.99, lastDynamicsAt: now - 5, lastStrengthenedAt: now - 5 } });
      // The encoding job changes the half-life without touching a timestamp.
      await table.update({ where: `id = '${uuid(2)}'`, values: { halfLifeDays: 30.4 } });
      await table.update({ where: `id = '${uuid(3)}'`, values: { memoryStrength: 0.9 } });
      return table.update(spec);
    },
  };
  const result = await applyDailyDecayBatch({ table: racing }, { now });
  assert.equal(result.decayed, 2);
  assert.equal(result.errors, 0);
  const after = Object.fromEntries((await table.query().toArray()).map((row) => [row.id, [row.memoryStrength, Number(row.lastDynamicsAt)]]));
  assert.deepEqual(after, {
    [uuid(1)]: [0.99, now - 5],
    [uuid(2)]: [0.8, now - 30 * DAY],
    // Decays from the strength it has now, not from the one in the snapshot.
    [uuid(3)]: [0.45, now],
    [uuid(4)]: [0.4, now],
    legacy: [0.8, now - 30 * DAY],
  });
});
