// Selection, listing, decision and write must agree on the same rows.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createDbAdapter } from "../lib/db-adapter.js";
import { buildUnconfirmedClause, isClassifiable, isOpenCriticalReview } from "../lib/critical-selection.js";
import { successorId } from "../lib/safe-update.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const lancedb = await import("@lancedb/lancedb");
const base = { text: "Sample", vector: [0, 0], type: "memory", status: "active", memoryKind: "memory", origin: "dm", memoryClass: "standard",
  epistemicStatus: "observed", previousVersion: "", sourceTurnId: "", chunkGroupId: "", expiresAt: 0 };
const PAST = Date.now() - 60_000, FUTURE = Date.now() + 3_600_000;
const states = [
  ["plain", {}, true], ["future expiry", { expiresAt: FUTURE }, true], ["empty status", { status: "" }, true], ["empty kind", { memoryKind: "" }, true],
  ["expired", { expiresAt: PAST }, false], ["deleted", { status: "deleted" }, false], ["superseded", { status: "superseded" }, false],
  ["reminder", { memoryKind: "reminder" }, false], ["invalidated", { epistemicStatus: "invalidated" }, false],
];

async function open(t, rows, confirmed = false) {
  const db = await lancedb.connect(join(makeTempDir("critical-selection-"), "main"));
  const table = await db.createTable("memories", rows.map(row => ({ ...base, id: randomUUID(), createdAt: PAST, confirmed, ...row })));
  const warnings = [];
  const adapter = createDbAdapter({ basePath: makeTempDir("critical-base-"), getTable: async () => table,
    logger: { info() {}, debug() {}, warn: message => warnings.push(String(message)) } });
  t.after(async () => { await adapter.shutdown(); table.close(); db.close(); });
  return { adapter, table, warnings };
}

test("one table: every use case accepts exactly the same card states", async t => {
  for (const confirmed of [false, 0]) {
    const cards = states.flatMap(([name, state]) => ["memory", "person"].map(type => ({ id: randomUUID(), name, type, ...state })));
    const extra = [
      { id: randomUUID(), name: "disputed", epistemicStatus: "disputed" },
      { id: randomUUID(), name: "dream", origin: "dream" }, { id: randomUUID(), name: "dream class", memoryClass: "dream" },
      { id: randomUUID(), name: "typed", type: "fakt" },
      { id: randomUUID(), name: "decided", type: "person", confirmed: confirmed === 0 ? 1 : true },
    ];
    const all = [...cards, ...extra];
    const { adapter, warnings } = await open(t, all.map(({ name, ...row }) => row), confirmed);
    const names = rows => rows.map(row => all.find(card => card.id === row.id).name).sort();
    const good = states.filter(([, , ok]) => ok).map(([name]) => name).sort();
    assert.deepEqual(names(await adapter.findRecentUnclassified("main")), good);
    assert.deepEqual(names(await adapter.findPendingCriticalReviews("main", { strict: true })), good);
    assert.deepEqual(names(await adapter.findUnconfirmedCritical("main", { olderThan: Date.now() })), good);
    for (const card of cards) {
      if (card.type === "person") {
        assert.equal((await adapter.markCriticalAccepted("main", card.id)).ok, good.includes(card.name), card.name);
      } else if (good.includes(card.name)) {
        assert.equal((await adapter.updateCardType("main", card.id, "fakt", [], { onlyUnclassified: true })).ok, true, card.name);
      } else {
        // Expired, deleted or foreign rows never reach the update.
        const result = await adapter.updateCardType("main", card.id, "fakt", [], { onlyUnclassified: true }).catch(() => ({ ok: false }));
        assert.equal(result.ok, false, card.name);
      }
    }
    assert.deepEqual(warnings.filter(line => line.includes(".where")), [], "the prefilter fits the column types");
  }
});

test("closed rows do not take places from open ones", async t => {
  const closed = Array.from({ length: 600 }, (_, i) => ({ type: "person", ...states[4 + i % 5][1] }));
  const { adapter } = await open(t, [...closed, { type: "person", text: "Open" }]);
  assert.equal((await adapter.findPendingCriticalReviews("main", { strict: true })).length, 1);
  assert.equal((await adapter.findUnconfirmedCritical("main", { olderThan: Date.now(), scanLimit: 1 })).length, 1);
});

test("a correction outside the time window keeps the card from being selected", async t => {
  const id = randomUUID();
  const { adapter } = await open(t, [
    { id, text: "Old wording" },
    { id: successorId(id), previousVersion: id, text: "New wording", createdAt: Date.now() - 5 * 86_400_000 },
    { text: "Independent" },
  ]);
  const selected = await adapter.findRecentUnclassified("main");
  assert.deepEqual(selected.map(card => card.content), ["Independent"]);
});

test("a failed selection is an error, not an empty or unfiltered result", async () => {
  const table = { schema: async () => ({ fields: Object.keys(base).concat("id", "createdAt", "confirmed").map(name => ({ name })) }),
    query: () => ({ where() { return this; }, limit() { return this; }, select() { return this; }, async toArray() { throw new Error("read failed"); } }) };
  const adapter = createDbAdapter({ getTable: async () => table, logger: { info() {}, warn() {}, debug() {} } });
  await assert.rejects(adapter.findRecentUnclassified("main"), /read failed/);
  await assert.rejects(adapter.findPendingCriticalReviews("main", { strict: true }), /read failed/);
});

test("string confirmations and missing fields keep their meaning", () => {
  assert.match(buildUnconfirmedClause("Utf8"), /lower\(trim\(confirmed\)\) NOT IN \('true', '1'\)/);
  assert.equal(isOpenCriticalReview({ type: "person" }), true);
  assert.equal(isOpenCriticalReview({ type: "person", confirmed: "true" }), false);
  assert.equal(isClassifiable({}), true);
  assert.equal(isClassifiable({ status: "conflict" }), false);
});

test("A10 a decision during the scan never hides another open card", async t => {
  const rows = Array.from({ length: 501 }, () => ({ id: randomUUID(), type: "person" }));
  const { adapter, table } = await open(t, rows);
  const query = table.query.bind(table);
  let decided = false;
  table.query = () => {
    const builder = query(), read = builder.toArray.bind(builder);
    builder.toArray = async () => {
      const page = await read();
      if (!decided) {
        decided = true;
        await table.update({ where: `id = '${rows[0].id}'`, values: { confirmed: true } });
      }
      return page;
    };
    return builder;
  };
  const found = new Set((await adapter.findPendingCriticalReviews("main", { forReferences: true, strict: true })).map(card => card.id));
  for (const row of rows.slice(1)) assert.ok(found.has(row.id));
});

test("A10 an interrupted fallback reports incomplete instead of empty", async () => {
  const table = { schema: async () => { throw new Error("no schema"); }, query: () => ({ offset() { return this; }, limit(n) { this.n = n; return this; },
    async toArray() { return Array.from({ length: this.n }, () => ({ id: randomUUID(), type: "note" })); } }) };
  const adapter = createDbAdapter({ getTable: async () => table, logger: { info() {}, warn() {}, debug() {} } });
  await assert.rejects(adapter.findUnconfirmedCritical("main", { olderThan: Date.now() }), /Incomplete critical card scan/);
});

test("A10 only an expression the table cannot evaluate justifies a full read", async () => {
  for (const [message, rejected] of [["io timeout on object store", true], ["Error resolving filter expression: No field named x", false]]) {
    const table = { schema: async () => ({ fields: ["id", "type", "createdAt", "confirmed"].map(name => ({ name })) }),
      query: () => ({ where() { this.failing = true; return this; }, limit() { return this; }, select() { return this; },
        async toArray() { if (this.failing) throw new Error(message); return []; } }) };
    const adapter = createDbAdapter({ getTable: async () => table, logger: { info() {}, warn() {}, debug() {} } });
    const read = adapter.findUnconfirmedCritical("main", { olderThan: Date.now() });
    if (rejected) await assert.rejects(read, /io timeout/);
    else assert.deepEqual(await read, []);
  }
});

test("A10 legacy numeric and text confirmations match the shared rule", async t => {
  const { adapter } = await open(t, [{ type: "person", text: "two", confirmed: 2 }, { type: "person", text: "one", confirmed: 1 }], 0);
  assert.deepEqual((await adapter.findPendingCriticalReviews("main", { strict: true })).map(card => card.title.slice(0, 3)), ["two"]);
  const text = await open(t, ["TRUE ", "1", "false", ""].map(confirmed => ({ type: "person", text: "c" + confirmed, confirmed })), "false");
  const cards = await text.adapter.findPendingCriticalReviews("main", { strict: true });
  assert.equal(cards.length, 2);
  assert.deepEqual(text.warnings.filter(line => line.includes(".where")), []);
});

test("A10 unusable cards and tables never reach the model", async t => {
  const { adapter, warnings } = await open(t, [{ id: "a".repeat(64), text: "Hash" }, { id: "b".repeat(64), type: "person" }, { text: "Usable" }]);
  assert.deepEqual((await adapter.findRecentUnclassified("main")).map(card => card.content), ["Usable"]);
  assert.deepEqual(await adapter.findPendingCriticalReviews("main", { strict: true }), []);
  assert.equal(warnings.filter(line => line.includes("skipped 1 card(s) without a UUID")).length, 2);

  let reads = 0, migrations = 0;
  const fields = ["id", "text", "createdAt", "status"];
  const table = { schema: async () => ({ fields: fields.map(name => ({ name })) }), query() { reads++; return { where() { return this; }, limit() { return this; },
    select() { return this; }, async toArray() { return []; } }; },
    async addColumns([column]) { if (++migrations < 4) throw new Error("busy"); fields.push(column.name); } };
  const legacy = createDbAdapter({ getTable: async () => table, logger: { info() {}, warn() {}, debug() {} } });
  await assert.rejects(legacy.findRecentUnclassified("main"), /Classification columns are missing/);
  assert.equal(reads, 0);
  assert.deepEqual(await legacy.findRecentUnclassified("main"), []);
});

test("A10 a card which expires while the write waits keeps its type", async t => {
  const expiresAt = Date.now() + 400;
  const { adapter, table } = await open(t, [{ expiresAt }]);
  const [card] = await adapter.findRecentUnclassified("main");
  const query = table.query.bind(table);
  let reads = 0;
  table.query = () => {
    const builder = query(), read = builder.toArray.bind(builder);
    builder.toArray = async () => {
      const rows = await read();
      // The second read looks for a neighboring version, after the first lifetime check.
      if (++reads === 2) await new Promise(resolve => setTimeout(resolve, Math.max(0, expiresAt - Date.now()) + 20));
      return rows;
    };
    return builder;
  };
  await assert.rejects(adapter.updateCardType("main", card.id, "person", [], { onlyUnclassified: true }), /Stale classification group/);
  assert.equal((await query().toArray())[0].type, "memory");
});
