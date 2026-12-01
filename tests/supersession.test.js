import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { runSupersessionScan, parseSupersessionVerdict, selectSupersessionCandidates, supersessionScanReads } from "../lib/supersession-scan.js";
import { openSupersessionStore, supersessionHash } from "../lib/supersession-store.js";
import { applySupersession, recordRenderedSupersession, resolveSupersessionConfig, supersessionMetrics, supersessionRecallSummary } from "../lib/supersession-recall.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { createControlUiHttpHandler } from "../lib/setup/control-ui-plugin-runtime.js";
import { renderStatus } from "../lib/telegram-commands/status.js";
import { readAtOf } from "../engine/config/engine-config-schema.js";
import { buildSupersessionReport } from "../scripts/supersession-report.mjs";

const sessionKey = "agent:main:telegram:default:direct:42";
const memoryCtx = { agentId: "main" };
const config = resolveSupersessionConfig({ mode: "shadow" });
const row = (createdAt, similarity, overrides = {}) => ({
  id: randomUUID(), text: `Stand ${createdAt}`, createdAt, status: "active", origin: "dm",
  sourceMessageRole: "user", sessionKey, agentId: "main",
  vector: [similarity, Math.sqrt(1 - similarity * similarity)], ...overrides,
});
const verdict = { relation: "ERSETZT", confidence: 0.95, reason: "neuer Arbeitsstand" };

// The helper removes the directory when the test process exits. Removing it in
// t.after fails on Windows while a timed-out recall still holds the sidecar open.
function fixture() {
  return makeTempDir("supersession-test-");
}

test("candidate ranking applies inclusive lower and exclusive upper cosine bounds, chronology, ACL and chunk grouping", async () => {
  const newer = row(10, 1, { chunkGroupId: "current" });
  const a = row(1, 0.8, { chunkGroupId: "other" });
  const b = row(2, 0.9, { chunkGroupId: "other" });
  const low = row(3, 0.6);
  const candidates = [
    a, b, low, row(4, 0.59), row(4, 0.97), row(4, 0.98), row(10, 0.95), row(11, 0.95),
    row(4, 0.95, { sessionKey: sessionKey.replace("42", "43") }),
    row(4, 0.95, { scope: "user", ownerUserId: "telegram:42" }),
    row(4, 0.95, { agentId: "different" }),
    row(4, 0.95, { memoryClass: "dream" }), row(4, 0.95, { sourceMessageRole: "" }),
    row(4, 0.95, { origin: "internal" }), row(4, 0.95, { chunkGroupId: "current" }),
  ];
  assert.deepEqual((await selectSupersessionCandidates(newer, candidates, memoryCtx)).map(r => r.id), [b.id, low.id]);
});

test("groups share a room across thread suffixes but never across chats", async () => {
  const group = "agent:main:telegram:default:group:-42";
  const newer = row(10, 1, { origin: "group", sessionKey: group + ":thread:1" });
  const older = row(1, 0.8, { origin: "group", sessionKey: group + ":thread:2" });
  const foreign = row(2, 0.9, { origin: "group", sessionKey: group.replace("-42", "-43") });
  assert.deepEqual(await selectSupersessionCandidates(newer, [older, foreign], memoryCtx), [older]);
});

test("verdict parser requires a single strict JSON object with all three typed fields", () => {
  assert.deepEqual(parseSupersessionVerdict(JSON.stringify(verdict)), verdict);
  for (const bad of [null, "```json\n{}\n```", "null", JSON.stringify({ ...verdict, extra: true }),
    JSON.stringify({ ...verdict, confidence: "0.95" }), JSON.stringify({ ...verdict, confidence: 1.01 }),
    JSON.stringify({ ...verdict, reason: "" }), JSON.stringify({ ...verdict, relation: "REPLACES" })]) {
    assert.equal(parseSupersessionVerdict(bad), null);
  }
});

test("latest append-only revision wins and raw text is absent from the sidecar", (t) => {
  const baseDir = fixture(t);
  const [a, b] = [row(100, 0.8), row(200, 1)];
  const db = openSupersessionStore(baseDir, "main", { write: true });
  db.record("", a, b, verdict, "test-model", 1000);
  assert.equal(db.links("", a.id, 0.9)[0].newHash, supersessionHash(b.text));
  db.record("", a, b, { ...verdict, relation: "ERGÄNZT" }, "test-model", 1001);
  assert.deepEqual(db.links("", a.id, 0.9), []);
  assert.equal(db.counts().ERSETZT, 1);
  assert.equal(db.counts().ERGÄNZT, 1);
  if (process.platform !== "win32") assert.equal(statSync(db.path).mode & 0o777, 0o600);
  db.close();
  assert.equal(readFileSync(db.path).includes(verdict.reason), false);
  assert.equal(readFileSync(db.path).includes(a.text), false);
});

test("durable global daily cap, per-run cap, and error breaker count attempts before calls", async (t) => {
  const baseDir = fixture(t);
  const now = 1_000_000;
  const older = Array.from({ length: 5 }, (_, i) => row(10 + i, 0.8));
  for (const agentId of ["main", "second", "third"]) {
    const db = openSupersessionStore(baseDir, agentId, { write: true });
    db.checkpoint("", { createdAt: 1, id: "" });
    db.close();
  }
  let calls = 0;
  const run = (agentId, limits, response) => runSupersessionScan({
    baseDir, agentId, namespace: "", memoryCtx: { agentId },
    config: { ...config, ...limits }, now: () => now,
    readNewer: async () => [row(200, 1, { agentId, sessionKey: sessionKey.replace("main", agentId) })],
    readOlder: () => older.map(r => ({ ...r, agentId, sessionKey: sessionKey.replace("main", agentId) })),
    complete: async () => { calls++; return response; },
  });
  const first = await run("main", { maxCallsPerRun: 2, maxCallsPerDay: 3 }, { text: JSON.stringify(verdict), model: "test" });
  assert.equal(first.checked, 2);
  assert.equal(first.reason, "run_limit");
  const second = await run("second", { maxCallsPerRun: 2, maxCallsPerDay: 3 }, { text: "bad" });
  assert.equal(second.failed, 1);
  assert.equal(second.reason, "daily_limit");
  assert.equal(calls, 3);
  const breaker = await run("third", { maxCallsPerRun: 10, maxCallsPerDay: 20 }, { text: "bad" });
  assert.equal(breaker.failed, 3);
  assert.equal(breaker.reason, "error_rate");
});

test("recall shadow, on, off, stale hashes, request ACL, chain and deadline", async (t) => {
  const baseDir = fixture(t);
  const [a, b, c] = [row(100, 0.8), row(200, 0.9), row(300, 1)];
  const db = openSupersessionStore(baseDir, "main", { write: true });
  db.record("", a, b, verdict, "test-model", 1000);
  db.record("", b, c, verdict, "test-model", 1001);
  // A corrupt/manual reverse edge cannot make the scan loop or override order.
  db.record("", c, a, verdict, "test-model", 1002);
  db.close();
  const baseline = [{ entry: a, score: 0.8 }];
  const rows = new Map([a, b, c].map(r => [r.id, r]));
  const options = {
    baseDir, agentId: "main", memoryCtx, sessionKey, namespace: "",
    withReader: fn => fn(id => rows.get(id)), logger: { debug() {} },
  };
  const shadow = await applySupersession(baseline, { ...options, config });
  assert.strictEqual(shadow.results, baseline);
  assert.equal(shadow.marked, 1);
  assert.equal(shadow.inserted, 1);
  const active = { ...options, config: { ...config, mode: "on" } };
  const on = await applySupersession(baseline, active);
  assert.deepEqual(on.results.map(r => r.entry.id), [c.id, a.id]);
  assert.equal(on.results[1].replacement.id, c.id);
  const noSlots = { ...active, config: { ...active.config, maxInserted: 0 } };
  assert.strictEqual((await applySupersession(baseline, noSlots)).results, baseline);
  const alreadyRendered = await applySupersession(baseline, { ...active, existingIds: new Set([c.id]) });
  assert.equal(alreadyRendered.marked, 1);
  assert.equal(alreadyRendered.inserted, 0);
  assert.equal(alreadyRendered.results[0].replacement.id, c.id);
  const present = await applySupersession([...baseline, { entry: c, score: 0.7 }], active);
  assert.equal(present.inserted, 0);
  assert.equal(present.results[0].replacement.id, c.id);
  const off = await applySupersession(baseline, { ...active, config: { ...config, mode: "off" }, withReader: assert.fail });
  assert.strictEqual(off.results, baseline);
  rows.set(b.id, { ...b, scope: "user", ownerUserId: "telegram:99" });
  assert.strictEqual((await applySupersession(baseline, active)).results, baseline);
  rows.set(b.id, { ...b, text: "changed" });
  assert.strictEqual((await applySupersession(baseline, active)).results, baseline);
  const timeout = await applySupersession(baseline, {
    ...active, config: { ...active.config, timeoutMs: 5 },
    withReader: () => new Promise(resolve => setTimeout(resolve, 30)),
  });
  assert.strictEqual(timeout.results, baseline);
  assert.equal(timeout.timedOut, true);
});

test("the manifest and engine runtime have the same guarded defaults", () => {
  const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  const schema = manifest.configSchema.properties.recall.properties.supersession;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.properties.mode.enum, ["off", "shadow", "on"]);
  assert.deepEqual(Object.fromEntries(Object.entries(schema.properties).map(([name, p]) => [name, p.default])), resolveSupersessionConfig());
  assert.equal(resolveSupersessionConfig().mode, "off");
  assert.equal(resolveSupersessionConfig({ mode: "bogus", timeoutMs: Infinity }).mode, "off");
  assert.equal(resolveSupersessionConfig({ timeoutMs: Infinity }).timeoutMs, 150);
  assert.equal(readAtOf("recall.supersession.timeoutMs"), "construction");
});

test("lookup counters agree in status and dashboard, with weighted totals and the longest lookup", async () => {
  const baseDir = fixture();
  const [a, b] = [row(100, 0.8), row(200, 1)];
  const store = openSupersessionStore(baseDir, "main", { write: true });
  store.record("", a, b, verdict, "test-model", 1000);
  store.close();
  const options = { baseDir, agentId: "main", memoryCtx, sessionKey, namespace: "",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000 }) };
  const baseline = [{ entry: a, score: 0.8 }];
  const initial = supersessionRecallSummary(baseDir, ["main"]);
  assert.equal(initial.total.avgMs, 0);
  assert.equal(initial.total.timeoutRate, 0);
  assert.equal(initial.total.maxMs, 0);
  const fast = await applySupersession(baseline, { ...options, withReader: fn => fn(id => id === a.id ? a : b) });
  recordRenderedSupersession(baseDir, "main", fast);
  let releaseReader;
  const reading = new Promise(resolve => { releaseReader = resolve; });
  const slow = await applySupersession(baseline, { ...options, deadlineMs: 30, withReader: () => reading });
  releaseReader(null);
  assert.equal(slow.timedOut, true);
  assert.strictEqual(slow.results, baseline);
  const other = await applySupersession(baseline, { ...options, agentId: "worker", withReader: assert.fail });
  const status = supersessionMetrics(baseDir, "main");
  const summary = supersessionRecallSummary(baseDir, ["main", "idle", "main"]);
  assert.deepEqual(summary.byAgent.map(({ agentId }) => agentId), ["idle", "main", "worker"]);
  assert.deepEqual(summary.byAgent[1], { agentId: "main", ...status.recall });
  const ms = fast.ms + slow.ms + other.ms;
  const maxMs = Math.max(fast.ms, slow.ms, other.ms);
  assert.deepEqual(summary.total, { recalls: 3, marked: 1, inserted: 1, plannedMarked: 1,
    plannedInserted: 1, timeouts: 1, ms, maxMs, avgMs: ms / 3, timeoutRate: 1 / 3 });
  assert.equal(supersessionRecallSummary(fixture()).total.recalls, 0, "keine Zahlen aus einer anderen Speicherwurzel");

  const statusText = renderStatus({ supersession: { mode: "on", ...status } });
  assert.match(renderStatus({ supersession: { mode: "off" } }), /Supersession lookup is off/);
  assert.match(statusText, /since gateway start.*2 lookups/);
  assert.match(statusText, /1 timeouts \(50\.0%\)/);
  assert.ok(statusText.includes(`${status.recall.avgMs.toFixed(1)} ms average, ${status.recall.maxMs} ms max`));
  const config = { recall: { supersession: { mode: "on" } } };
  const projection = buildControlPlaneProjection({ config, supersessionRecall: {
    byAgent: summary.byAgent.map(counts => ({ ...counts, text: a.text })),
    total: { ...summary.total, model: "test-model" },
  } });
  assert.deepEqual(projection.supersessionRecall, summary);
  assert.doesNotMatch(JSON.stringify(projection.supersessionRecall), /Stand 100|test-model|scope/);
  assert.equal(buildControlPlaneProjection({ supersessionRecall: summary }).supersessionRecall, null);
  const handler = createControlUiHttpHandler({ getProjection: async () => projection });
  const response = { setHeader() {}, end(body) { this.body = body; } };
  await handler({ method: "GET", url: "/plugins/memory-lancedb-namespaced/control" }, response);
  assert.match(response.body, /Supersession since gateway start/);
  assert.match(response.body, /<th[^>]*>Total<\/th><td>3<\/td><td>[\d.]+ ms<\/td><td>\d+ ms<\/td><td>1 \(33\.3%\)<\/td><td>1 \(1 planned\)<\/td><td>1 \(1 planned\)<\/td>/);
  assert.match(response.body, /<th[^>]*>main<\/th><td>2<\/td>/);
  assert.match(response.body, /<th[^>]*>idle<\/th><td>0<\/td>/);
});

test("Lance read adapter pages newer rows and ranks Arrow vectors without row writes", async (t) => {
  const { connect } = await import("@lancedb/lancedb");
  const connection = await connect(fixture(t));
  const older = row(10, 0.8);
  const newer = row(20, 1);
  try {
    const table = await connection.createTable("memories", [newer, older, row(30, 0.9)]);
    try {
      const reads = supersessionScanReads(table);
      const page = await reads.readNewer({ createdAt: 10, id: older.id }, 25);
      assert.deepEqual(page.map(entry => entry.id), [newer.id]);
      assert.deepEqual((await selectSupersessionCandidates(page[0], reads.readOlder(page[0]), memoryCtx)).map(entry => entry.id), [older.id]);
      assert.equal(await table.countRows(), 3);
    } finally {
      table.close();
    }
  } finally {
    connection.close();
  }
});

test("native reads cap both pages, preserve timestamp/UUID order and prefilter the chat before ranking", async (t) => {
  const { connect } = await import("@lancedb/lancedb");
  const connection = await connect(fixture(t));
  const group = "agent:main:telegram:primary:group:room.42'";
  const fields = { origin: "group", sessionKey: `${group}:thread:2`, unused: "never projected" };
  const older = row(10, 0.8, { ...fields, sessionKey: "agent:main:telegram:secondary:group:room.42':topic:3" });
  const id = n => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
  const tied = Array.from({ length: 102 }, (_, i) => row(20, 1, { ...fields, id: id(i) }));
  const crowd = Array.from({ length: 22 }, (_, i) => row(11, 0.95 - i / 1000, fields));
  const foreign = Array.from({ length: 21 }, () => row(12, 0.96, { ...fields, sessionKey: group.replace("room.42", "roomx42") }));
  try {
    const table = await connection.createTable("memories", [...tied.toReversed(), ...crowd, ...foreign, older]);
    try {
      const { readNewer, readOlder } = supersessionScanReads(table);
      const page = await readNewer({ createdAt: 12, id: "ffffffff-ffff-ffff-ffff-ffffffffffff" }, 20);
      assert.deepEqual(page.map(entry => entry.id), tied.slice(0, 100).map(entry => entry.id));
      assert.equal(page[0].unused, undefined);
      assert.deepEqual((await readNewer(page.at(-1), 20)).map(entry => entry.id), tied.slice(100).map(entry => entry.id));
      const candidates = [];
      for await (const candidate of readOlder(page[0])) candidates.push(candidate);
      assert.equal(candidates.length, 20);
      assert.ok(candidates.every(entry => crowd.some(r => r.id === entry.id)));
      assert.equal(candidates[0].unused, undefined);
      const sameRoom = [];
      for await (const candidate of readOlder({ ...tied[0], createdAt: 11 })) sameRoom.push(candidate.id);
      assert.deepEqual(sameRoom, [older.id]);
    } finally {
      table.close();
    }
  } finally {
    connection.close();
  }
});

test("a table without usable vector search is counted, with no fallback or watermark advance", async (t) => {
  const baseDir = fixture(t);
  const store = openSupersessionStore(baseDir, "main", { write: true });
  store.checkpoint("", { createdAt: 1, id: "" });
  store.close();
  for (const table of [{ query: assert.fail }, { vectorSearch: () => { throw new Error("unsupported"); } }]) {
    const result = await runSupersessionScan({
      baseDir, agentId: "main", namespace: "", memoryCtx, config, now: () => 1_000_000,
      ...supersessionScanReads(table),
      readNewer: table.vectorSearch ? () => [row(100, 1)] : assert.fail,
      complete: assert.fail,
    });
    assert.equal(result.reason, "vector_search_unavailable");
    assert.equal(result.skippedTables, 1);
    assert.equal(result.checked, 0);
  }
  const after = openSupersessionStore(baseDir, "main");
  try {
    assert.equal(after.cursor("").createdAt, 1);
    assert.equal(after.stats().skippedTables, 2);
  } finally {
    after.close();
  }
});

test("report counts verdicts by UTC day and class and checks stale edges outside the sample", async (t) => {
  const { connect } = await import("@lancedb/lancedb");
  const baseDir = fixture(t);
  const dbPath = join(baseDir, "main");
  mkdirSync(dbPath);
  const [a, b, c, d] = [row(100, 0.8), row(200, 1), row(300, 1), row(400, 1)];
  const day = Date.UTC(2026, 11, 1);
  const sidecar = openSupersessionStore(baseDir, "main", { write: true });
  sidecar.record("", a, b, verdict, "test-model", day);
  sidecar.record("", a, c, verdict, "test-model", day);
  sidecar.record("", a, d, { ...verdict, relation: "ERGÄNZT" }, "test-model", day + 86_400_000);
  sidecar.record("other", c, d, verdict, "test-model", day);
  sidecar.close();
  const connection = await connect(dbPath);
  try {
    const table = await connection.createTable("memories", [a, { ...b, text: "changed B" }, { ...c, text: "changed C" }, d]);
    table.close();
    const report = JSON.parse(JSON.stringify(await buildSupersessionReport({ base: baseDir, agent: "main", count: 1 })));
    assert.deepEqual(report.countsByDay, { "2026-12-01": { ERSETZT: 2 }, "2026-12-02": { "ERGÄNZT": 1 } });
    assert.equal(report.staleLinks, 2);
    assert.equal(report.sample.length, 1);
    assert.equal(report.sample[0].stale, true);
    assert.equal(report.sample[0].newerText, undefined);
  } finally {
    connection.close();
  }
});

test("first run sets the watermark and a capped run resumes without rejudging a completed pair or chunk", async (t) => {
  const baseDir = fixture(t);
  let now = 1_000_000;
  const olderRows = [row(100, 0.8), row(200, 0.8)];
  const firstChunk = row(1_100_000, 1, { chunkGroupId: "message" });
  const secondChunk = row(1_100_001, 1, { chunkGroupId: "message" });
  const calls = [];
  const run = (maxCallsPerRun) => runSupersessionScan({
    baseDir, agentId: "main", namespace: "", memoryCtx, now: () => now,
    config: { ...config, maxCallsPerRun },
    readNewer: (cursor, cutoff) => [firstChunk, secondChunk].filter(r => r.createdAt > cursor.createdAt && r.createdAt <= cutoff),
    readOlder: () => olderRows,
    complete: async messages => {
      calls.push(JSON.parse(messages[1].content));
      return { model: "test", text: JSON.stringify(verdict) };
    },
  });
  assert.equal((await run(1)).reason, "initialized");
  assert.equal(calls.length, 0);
  now += 1_000_000;
  assert.equal((await run(1)).checked, 1);
  assert.equal((await run(5)).checked, 1);
  assert.equal((await run(5)).checked, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(new Set(calls.map(call => call.A.text)), new Set(olderRows.map(r => r.text)));
  assert.ok(calls.every(call => call.B.text === firstChunk.text));
});
