import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { makeTempDir } from "./helpers/temp-dir.js";
import { dryRunSupersessionBackfill, openSupersessionBackfillAgents, runSupersessionScan, parseSupersessionVerdict, selectSupersessionCandidates, supersessionScanReads } from "../lib/supersession-scan.js";
import { openSupersessionStore, reserveBackfillCall, supersessionBackfillProgress, supersessionDirectory, supersessionHash } from "../lib/supersession-store.js";
import { applySupersession, recordRenderedSupersession, resolveSupersessionConfig, supersessionMetrics, supersessionRecallSummary } from "../lib/supersession-recall.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { createControlUiHttpHandler } from "../lib/setup/control-ui-plugin-runtime.js";
import { renderStatus } from "../lib/telegram-commands/status.js";
import { readAtOf } from "../engine/config/engine-config-schema.js";
import { buildSupersessionReport } from "../scripts/supersession-report.mjs";
import { buildSupersessionBackfillEstimate } from "../scripts/supersession-backfill.mjs";

const sessionKey = "agent:main:telegram:default:direct:42";
const memoryCtx = { agentId: "main" };
// Room for a loaded machine; the deadline itself has its own check below.
const config = resolveSupersessionConfig({ mode: "shadow", timeoutMs: 2000 });
const row = (createdAt, similarity, overrides = {}) => ({
  id: randomUUID(), text: `Stand ${createdAt}`, createdAt, status: "active", origin: "dm",
  sourceMessageRole: "user", sessionKey, agentId: "main",
  vector: [similarity, Math.sqrt(1 - similarity * similarity)], ...overrides,
});
const verdict = { relation: "ERSETZT", confidence: 0.95, reason: "neuer Arbeitsstand" };
const strictVerdict = JSON.stringify(verdict);
const verdictPrefix = '{"relation":"ERSETZT","confidence":0.95';
const verdictWithoutReason = `${verdictPrefix}}`;
const fencedVerdict = `\`\`\`json\n${strictVerdict}\n\`\`\``;
const fencedVerdictWithoutReason = `\`\`\`json\n${verdictWithoutReason}\n\`\`\``;
const brokenReason = `${verdictPrefix},"reason":"Stand "B" gilt"}`;
const invalidVerdicts = [
  ["empty", null],
  ["not_json_no_object", "private invalid output"],
  ["not_json_incomplete_fields", '{"relation":"ERSETZT","confi'],
  ["not_json_incomplete_fields", '{"confidence":0.95,"reason":"Stand "ERSETZT" gilt"}'],
  ["not_json_incomplete_fields", '{"relation":"ERSETZT","reason":"erste\nzweite Zeile","confidence":0.95}'],
  ["not_json_malformed_fields", '{"relation":"ERSETZT","confidence":0.95e'],
  ["not_json_malformed_fields", `Vorwort ${brokenReason}`],
  ["not_json_malformed_fields", `${verdictPrefix},"extra":`],
  ["not_json_multiple_objects", `${strictVerdict}\n${strictVerdict}`],
  ["not_json_multiple_objects", `${brokenReason}\n{`],
  ["duplicate_key", `{"relation":"WIEDERHOLT",${strictVerdict.slice(1)}`],
  ["duplicate_key", String.raw`{"relati\u006fn":"WIEDERHOLT",${strictVerdict.slice(1)}`],
  ["duplicate_key", `${verdictPrefix},"confidence":0.8}`],
  ["duplicate_key", `${brokenReason.slice(0, -1)},"confidence":0.8}`],
  ["duplicate_key", `${strictVerdict} "relation":"WIEDERHOLT","confidence":0.8`],
  ["shape", "null"],
  ["shape", `[${strictVerdict}]`],
  ["shape", JSON.stringify({ ...verdict, extra: true })],
  ["shape", JSON.stringify({ relation: verdict.relation, confidence: verdict.confidence, extra: true })],
  ["shape", JSON.stringify({ relation: verdict.relation })],
  ["relation", JSON.stringify({ ...verdict, relation: "REPLACES" })],
  ["relation", brokenReason.replace("ERSETZT", "ersetzt")],
  ["confidence", JSON.stringify({ ...verdict, confidence: "0.95" })],
  ["confidence", brokenReason.replace("0.95", '"0.95"')],
  ["confidence", JSON.stringify({ ...verdict, confidence: 1.01 })],
  ["confidence", JSON.stringify(verdict).replace("0.95", "1e999")],
  ["reason", JSON.stringify({ ...verdict, reason: 17 })],
  ["too_long", JSON.stringify({ ...verdict, reason: "x".repeat(2000) })],
];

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

test("strict verdicts accept typed fields and preserve valid reasons", () => {
  for (const reason of [verdict.reason, "x".repeat(300), "erste Zeile\nzweite Zeile", 'Text mit {"relation":"ERSETZT"}', ""]) {
    const valid = { ...verdict, reason };
    assert.deepEqual(parseSupersessionVerdict(JSON.stringify(valid)), valid);
  }
});

test("verdict parser extracts a fenced object or one with leading and trailing prose", () => {
  for (const wrapped of [fencedVerdict, `Urteil:\n${strictVerdict}\nEnde.`, `Zum Feld "reason":\n${strictVerdict}`]) {
    assert.deepEqual(parseSupersessionVerdict(wrapped), verdict);
  }
});

test("verdict parser accepts a complete object with only the judgment fields", () => {
  assert.deepEqual(parseSupersessionVerdict(verdictWithoutReason), { ...verdict, reason: "" });
});

test("verdict parser accepts a fenced object with only the judgment fields", () => {
  assert.deepEqual(parseSupersessionVerdict(fencedVerdictWithoutReason), { ...verdict, reason: "" });
});

test("forward and backfill count complete verdicts without a reason only under salvaged.reason", async () => {
  const baseDir = fixture();
  const [older, historical, recent] = [row(100, 0.8), row(200, 1), row(300, 1)];
  const store = openSupersessionStore(baseDir, "main", { write: true });
  store.checkpoint("", { createdAt: 250, id: "" });
  store.close();
  const responses = [verdictWithoutReason, fencedVerdictWithoutReason];
  const result = await runSupersessionScan({
    baseDir, agentId: "main", namespace: "", memoryCtx, now: () => 1_000_000,
    config: resolveSupersessionConfig({ mode: "on", backfill: { enabled: true } }),
    readNewer: () => [recent], readBackfill: () => [historical], readOlder: () => [older],
    complete: async () => ({ text: responses.shift() }),
  });
  for (const stats of [result, result.backfill]) {
    assert.deepEqual(stats.salvaged, { extracted: 0, reason: 1 });
    assert.equal(stats.failed, 0);
  }
});

test("verdict parser recovers typed judgment fields before a broken or truncated reason", () => {
  const expected = { ...verdict, reason: "" };
  for (const broken of [
    brokenReason,
    `${verdictPrefix},"reason":"Der Begriff "relation" kommt vor"}`,
    `${verdictPrefix},"reason":"erste\nzweite Zeile"}`,
    verdictPrefix,
    `${verdictPrefix},"rea`,
    `\`\`\`json\n${brokenReason}\n\`\`\``,
    '{"confidence":9.5e-1,"relation":"ERSETZT","reason":"abgeschnitten',
  ]) {
    assert.deepEqual(parseSupersessionVerdict(broken), expected);
  }
});

test("verdict parser rejects ambiguous or invalid judgment fields", () => {
  for (const [cause, bad] of invalidVerdicts) {
    assert.equal(parseSupersessionVerdict(bad), null, cause);
  }
});

test("forward and backfill report only stable codes for invalid verdicts", async () => {
  for (const [cause, response] of invalidVerdicts) {
    const baseDir = fixture();
    const [older, historical, recent] = [row(100, 0.8), row(200, 1), row(300, 1)];
    const store = openSupersessionStore(baseDir, "main", { write: true });
    store.checkpoint("", { createdAt: 250, id: "" });
    store.close();
    const result = await runSupersessionScan({
      baseDir, agentId: "main", namespace: "", memoryCtx, now: () => 1_000_000,
      config: resolveSupersessionConfig({ mode: "on", backfill: { enabled: true } }),
      readNewer: () => [recent], readBackfill: () => [historical], readOlder: () => [older],
      complete: async () => ({ text: response }),
    });
    for (const stats of [result, result.backfill]) {
      assert.equal(stats.failures.invalid, 1);
      assert.equal(stats.failed, 1);
      assert.deepEqual(stats.invalidReasons, { [cause]: 1 });
      assert.deepEqual(stats.salvaged, { extracted: 0, reason: 0 });
    }
    assert.doesNotMatch(JSON.stringify(result), /neuer Arbeitsstand/);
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

test("N55-D-8 the lookup limits leave out single links, not the whole plan", async (t) => {
  const baseDir = fixture(t);
  const db = openSupersessionStore(baseDir, "main", { write: true });
  const rows = new Map();
  const add = createdAt => { const entry = row(createdAt, 1); rows.set(entry.id, entry); return entry; };
  const anchors = Array.from({ length: 12 }, (_, i) => add(100 + i));
  const newest = anchors.map((older, i) => {
    const newer = add(1000 + i);
    db.record("", older, newer, verdict, "test-model", 2000);
    for (let k = 0; k < 3; k++) db.record("", older, add(1100 + 10 * i + k), { ...verdict, relation: "ERGÄNZT" }, "test-model", 2000);
    return newer;
  });
  const crowded = add(50);
  for (let i = 0; i < 17; i++) db.record("", crowded, add(500 + i), { ...verdict, relation: "WIDERSPRICHT" }, "test-model", 2000);
  db.close();
  const logs = [];
  const run = (entries, visible = []) => applySupersession(entries.map(entry => ({ entry, score: 0.5 })), {
    baseDir, agentId: "main", memoryCtx, sessionKey, namespace: "", query: "Wie ist der Stand?", existingIds: visible.map(entry => entry.id),
    config: { ...config, mode: "on", timeoutMs: 2000 }, logger: { debug: message => logs.push(message) },
    withReader: fn => fn(id => rows.get(id), async ids => new Map(ids.map(id => [id, rows.get(id)]))),
  });
  const plan = await run(anchors, newest);
  assert.equal(plan.marked, anchors.length);
  assert.deepEqual(plan.results.filter(hit => hit.replacement).map(hit => hit.replacement.id), newest.map(entry => entry.id));
  const besideCrowded = await run([crowded, anchors[0]], [newest[0]]);
  assert.equal(besideCrowded.marked, 1);
  assert.ok(logs.some(message => /skipped=[1-9]/.test(message)));
  assert.equal(besideCrowded.results.find(hit => hit.entry.id === anchors[0].id).replacement.id, newest[0].id);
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
  const { backfill: backfillSchema, ...scanSchema } = schema.properties;
  const { backfill, ...scan } = resolveSupersessionConfig();
  assert.deepEqual(Object.fromEntries(Object.entries(scanSchema).map(([name, p]) => [name, p.default])), scan);
  assert.deepEqual(backfill, {
    enabled: false, maxCallsPerDay: 24, maxCallsPerRun: 3, maxMsPerRun: 30_000, minSimilarity: 0.75, maxSimilarity: 0.95,
    maxPairsPerRow: 2, maxAgeDays: 0,
  });
  assert.deepEqual(resolveSupersessionConfig({ backfill: { minSimilarity: 0.99, maxSimilarity: 0.9 } }).backfill, backfill);
  assert.equal(backfillSchema.additionalProperties, false);
  assert.equal(backfillSchema.properties.maxMsPerRun.maximum, 150_000);
  assert.equal(resolveSupersessionConfig({ jobTimeoutMs: 40_000, backfill: { maxMsPerRun: 60_000 } }).backfill.maxMsPerRun, 20_000);
  assert.ok([backfillSchema, ...Object.values(backfillSchema.properties)].every(field => !Object.hasOwn(field, "default")));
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
      for await (const candidate of reads.readOlder(page[0])) {
        assert.ok(Math.abs(candidate._distance - 0.4) < 1e-6);
      }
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
      const { readNewer, readOlder, readBackfill, readBackfillPair, hasBackfillRows, countBackfill } = supersessionScanReads(table);
      const page = await readNewer({ createdAt: 12, id: "ffffffff-ffff-ffff-ffff-ffffffffffff" }, 20);
      assert.deepEqual(page.map(entry => entry.id), tied.slice(0, 100).map(entry => entry.id));
      assert.equal(page[0].unused, undefined);
      assert.deepEqual((await readNewer(page.at(-1), 20)).map(entry => entry.id), tied.slice(100).map(entry => entry.id));
      const window = { anchor: { createdAt: 20, id: "" }, oldestAt: 11 };
      assert.equal(await countBackfill(window), crowd.length + foreign.length);
      const tiedWindow = { ...window, anchor: { createdAt: 20, id: tied.at(-1).id } };
      const reverse = await readBackfill(tiedWindow, null, null);
      assert.deepEqual(reverse.map(entry => entry.id), tied.toReversed().slice(0, 100).map(entry => entry.id));
      assert.ok(reverse[0].vector);
      assert.equal(await hasBackfillRows(tiedWindow, "main"), true);
      assert.equal(await hasBackfillRows(tiedWindow, "different"), false);
      assert.equal(await hasBackfillRows({ ...tiedWindow, cursor: { createdAt: 11, id: "" } }, "main"), false);
      assert.deepEqual((await readBackfillPair(older.id, reverse[0].id)).map(entry => entry.id), [older.id, reverse[0].id]);
      const remaining = await readBackfill(tiedWindow, reverse.at(-1));
      assert.deepEqual(remaining.slice(0, 2).map(entry => entry.id), tied.toReversed().slice(100).map(entry => entry.id));
      assert.equal(remaining.length, 2 + crowd.length + foreign.length);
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
  sidecar.record("", a, c, verdict, "test-model", day, "backfill");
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
    const filtered = await buildSupersessionReport({ base: baseDir, agent: "main", countsSource: "scan", sampleSource: "backfill" });
    assert.equal(filtered.countsByDay["2026-12-01"].ERSETZT, 1);
    assert.equal(filtered.staleLinks, 1);
    assert.deepEqual(filtered.sample.map(edge => [edge.source, edge.newer]), [["backfill", c.id]]);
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

test("historical scan resumes in reverse order after an abort, with independent budgets", async () => {
  const baseDir = fixture();
  const [a, b, historical, newestHistorical, recent] = [row(100, 0.8), row(200, 0.85), row(300, 1), row(400, 1), row(1_100_000, 1)];
  const calls = [];
  let now = 1_000_000;
  let controller = new AbortController();
  const options = {
    baseDir, agentId: "main", namespace: "", memoryCtx, now: () => now,
    config: resolveSupersessionConfig({
      mode: "on", maxCallsPerRun: 1, maxCallsPerDay: 1,
      backfill: { enabled: true, maxCallsPerRun: 2, maxCallsPerDay: 2 },
    }),
    readNewer: (cursor, cutoff) => recent.createdAt > cursor.createdAt && recent.createdAt <= cutoff ? [recent] : [],
    readBackfill: (_window, cursor) => [newestHistorical, historical, b, a].filter(item => !cursor || item.createdAt < cursor.createdAt),
    readOlder: newer => newer.id === historical.id || newer.id === recent.id ? [a, b] : [],
    readBackfillPair: () => [a, historical],
    complete: async messages => {
      const pair = JSON.parse(messages[1].content);
      calls.push([pair.A.text, pair.B.text]);
      if (pair.A.text === a.text && pair.B.text === historical.text && calls.length === 3) controller.abort();
      return { model: "test", text: JSON.stringify(verdict) };
    },
  };
  assert.equal((await runSupersessionScan({ ...options, config: { ...options.config, backfill: { enabled: false } } })).reason, "initialized");
  now += 1_000_000;
  const first = await runSupersessionScan({ ...options, signal: controller.signal });
  assert.equal(first.checked, 1);
  assert.equal(first.backfill.checked, 1);
  assert.equal(first.backfill.failed, 0);
  assert.equal(first.backfill.reason, "aborted");
  const progress = () => {
    const store = openSupersessionStore(baseDir, "main");
    try { return store.backfill(""); } finally { store.close(); }
  };
  assert.equal(progress().cursor.createdAt, newestHistorical.createdAt);
  controller = new AbortController();
  const capped = await runSupersessionScan({ ...options, signal: controller.signal });
  assert.equal(capped.reason, "daily_limit");
  assert.equal(capped.backfill.checked, 1);
  assert.equal(capped.backfill.reason, "complete");
  now += 86_400_000;
  const resumed = await runSupersessionScan({ ...options, signal: controller.signal });
  assert.equal(resumed.checked, 1);
  assert.equal(resumed.backfill.checked, 0);
  assert.deepEqual(calls, [
    [b.text, recent.text], [b.text, historical.text], [a.text, historical.text],
    [a.text, historical.text], [a.text, recent.text],
  ]);
  assert.equal(progress().cursor.createdAt, a.createdAt);
  assert.equal(progress().checkedRows, 4);
  assert.equal(progress().eligibleRows, 4);
  assert.equal(progress().done, true);
  assert.equal(supersessionMetrics(baseDir, "main").backfill.openFailures, 0);
  assert.equal(supersessionMetrics(baseDir, "main").backfill.finalFailures, 0);
});

test("backfill dry run and scan share ACL, normalized cosine band, pair cap and hash dedupe", async () => {
  const baseDir = fixture();
  const newer = row(700, 1, { vector: [2, 0] });
  const a = row(100, 0.89);
  const aRevision = { ...a, text: "edited since original judgment" };
  const b = row(200, 0.85);
  const c = row(300, 0.76);
  const excluded = [
    row(401, 0.95), row(402, 0.73), row(403, 0.92, { sessionKey: sessionKey.replace("42", "43") }),
    row(404, 0.92, { expiresAt: 500 }), row(405, 0.92, { ownerUserId: "user:v1:telegram:999" }),
  ];
  const newest = row(800, 1, { sessionKey: "" });
  const store = openSupersessionStore(baseDir, "main", { write: true });
  store.checkpoint("", { createdAt: 1_000, id: "" });
  store.record("", a, newer, verdict, "test-model", 1_000);
  store.record("", aRevision, newer, verdict, "test-model", 1_001);
  const path = store.path;
  store.close();
  const bytes = readFileSync(path);
  const options = {
    baseDir, agentId: "main", namespace: "", memoryCtx, now: () => 1_000_000,
    config: resolveSupersessionConfig({ mode: "on", backfill: { enabled: true } }),
    countBackfill: () => 2,
    readBackfill: (_window, cursor, _signal, inventory) => {
      assert.equal(inventory, undefined, "no gateway inventory pass");
      return cursor ? [] : [newest, newer];
    },
    readNewer: () => [],
    readOlder: () => [a, b, c, ...excluded],
  };
  const estimate = await dryRunSupersessionBackfill({ ...options, complete: assert.fail });
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(estimate.historicalRows, 2);
  assert.equal(estimate.eligibleRows, 1);
  assert.equal(estimate.pairsInBand, 3);
  assert.equal(estimate.similarityHistogram["0.85"], 2);
  assert.equal(estimate.similarityHistogram["0.75"], 1);
  assert.equal(estimate.estimatedCalls, 1);
  assert.equal(estimate.remainingBackfillRows, 2);
  assert.equal(estimate.estimatedDaysByCalls, 1);
  assert.equal(estimate.estimatedDaysByRows, 1);
  assert.equal(estimate.estimatedDays, 1);
  const called = [];
  const result = await runSupersessionScan({
    ...options,
    complete: async messages => {
      called.push(JSON.parse(messages[1].content).A.text);
      return { text: JSON.stringify(verdict) };
    },
  });
  assert.deepEqual(called, [b.text]);
  assert.equal(result.backfill.checked, 1);
  const progress = supersessionMetrics(baseDir, "main").backfill;
  assert.equal(progress.checkedRows, 2);
  assert.equal(progress.eligibleRows, 1);
  const completed = await dryRunSupersessionBackfill(options);
  assert.equal(completed.historicalRows, 2);
  assert.equal(completed.remainingBackfillRows, 0);
  assert.equal(completed.estimatedDays, 0);
});

test("dry run estimates the row limit from unread pages, including rows without a session key", async () => {
  const baseDir = fixture();
  const older = row(1, 0.8);
  const [unkeyed, keyed] = [row(2, 1, { sessionKey: "" }), row(2, 1)];
  const window = { anchor: { createdAt: 20_502, id: "" }, oldestAt: 1 };
  const options = {
    baseDir, agentId: "main", memoryCtx, now: () => 1_000_000,
    config: resolveSupersessionConfig({ backfill: { maxCallsPerDay: 1 } }),
    countBackfill: () => 21_000,
    readBackfill: (_window, cursor) => {
      const last = (cursor?.createdAt ?? 20_502) - 1;
      return Array.from({ length: Math.min(100, last - 1) }, (_, index) => {
        const createdAt = last - index;
        return { ...(createdAt <= 14 ? keyed : unkeyed), createdAt };
      });
    },
    readOlder: () => [older],
  };
  const store = openSupersessionStore(baseDir, "main", { write: true });
  try {
    store.saveBackfill("", { ...window, cursor: null });
    const initial = await dryRunSupersessionBackfill(options);
    assert.equal(initial.historicalRows, 21_000);
    assert.equal(initial.eligibleRows, 13);
    assert.equal(initial.remainingBackfillRows, 20_500);
    assert.equal(initial.estimatedCalls, 13);
    assert.equal(initial.estimatedDaysByCalls, 13);
    assert.equal(initial.estimatedDaysByRows, 22);
    assert.equal(initial.estimatedDays, 22);
    store.saveBackfill("", { ...window, cursor: { createdAt: 1002, id: unkeyed.id }, checkedRows: 19_500 });
    const resumed = await dryRunSupersessionBackfill(options);
    assert.equal(resumed.remainingBackfillRows, 1000);
    assert.equal(resumed.estimatedDaysByRows, 2);
    assert.equal(resumed.estimatedDays, 13);
  } finally {
    store.close();
  }
});

test("reset revisits a newly keyed row behind a completed reverse cursor and reuses judgments", async () => {
  const baseDir = fixture();
  const older = row(100, 0.8);
  const known = row(200, 1);
  const unkeyed = row(300, 1, { sessionKey: "" });
  const called = [];
  const options = {
    baseDir, agentId: "main", namespace: "", memoryCtx, now: () => 1_000_000,
    config: resolveSupersessionConfig({ mode: "on", backfill: { enabled: true } }),
    readNewer: () => [],
    readBackfill: () => [unkeyed, known, older],
    readOlder: newer => newer.id !== older.id ? [older] : [],
    complete: async messages => {
      called.push(JSON.parse(messages[1].content).B.text);
      return { text: JSON.stringify(verdict) };
    },
  };
  assert.equal((await runSupersessionScan(options)).backfill.checked, 1);
  assert.equal(supersessionMetrics(baseDir, "main").backfill.done, true);
  unkeyed.sessionKey = sessionKey;
  assert.equal(supersessionBackfillProgress(baseDir, "main", { reset: true }), 1);
  assert.equal((await runSupersessionScan(options)).backfill.checked, 1);
  assert.deepEqual(called, [known.text, unkeyed.text]);
});

test("salvaged verdicts count as successes and leave no backfill retry", async () => {
  const baseDir = fixture();
  const [older, historical, recent] = [row(100, 0.8), row(200, 1), row(300, 1)];
  const store = openSupersessionStore(baseDir, "main", { write: true });
  store.checkpoint("", { createdAt: 250, id: "" });
  store.close();
  const responses = [fencedVerdict, brokenReason];
  const options = {
    baseDir, agentId: "main", namespace: "", memoryCtx, now: () => 1_000_000,
    config: resolveSupersessionConfig({ mode: "on", backfill: { enabled: true } }),
    readNewer: cursor => cursor.createdAt < recent.createdAt ? [recent] : [],
    readBackfill: () => [historical], readOlder: () => [older],
    complete: async () => ({ text: responses.shift() }),
  };
  const result = await runSupersessionScan(options);
  assert.deepEqual(result.salvaged, { extracted: 1, reason: 0 });
  assert.deepEqual(result.backfill.salvaged, { extracted: 0, reason: 1 });
  for (const stats of [result, result.backfill]) {
    assert.equal(stats.checked, 1);
    assert.equal(stats.failed, 0);
    assert.equal(stats.failures.invalid, 0);
    assert.deepEqual(stats.invalidReasons, {});
    assert.deepEqual(stats.classes, { ERSETZT: 1 });
  }
  assert.doesNotMatch(JSON.stringify(result), /Stand|Arbeitsstand/);
  const progress = supersessionMetrics(baseDir, "main").backfill;
  assert.equal(progress.openFailures, 0);
  assert.equal(progress.finalFailures, 0);
  assert.equal(progress.done, true);
  assert.equal((await runSupersessionScan(options)).backfill.checked, 0);

  const saved = openSupersessionStore(baseDir, "main");
  try {
    assert.deepEqual(saved.counts("backfill"), { ERSETZT: 1 });
    assert.equal(saved.failureCounts("backfill"), undefined);
  } finally {
    saved.close();
  }
});

test("a failed historical pair is retried once on a later run and survives the row checkpoint", async () => {
  const baseDir = fixture();
  const [a, b, next, newer] = [row(100, 0.89), row(200, 0.85), row(300, 1), row(400, 1)];
  const calls = [];
  const options = {
    baseDir, agentId: "main", namespace: "", memoryCtx, now: () => 1_000_000,
    config: resolveSupersessionConfig({ mode: "on", backfill: { enabled: true, maxCallsPerRun: 1 } }),
    readNewer: () => [],
    readBackfill: (_window, cursor) => [newer, next].filter(row => !cursor || row.createdAt < cursor.createdAt),
    readOlder: row => row.id === newer.id ? [a] : [b],
    readBackfillPair: () => [a, newer],
    complete: async messages => {
      const { A } = JSON.parse(messages[1].content);
      calls.push(A.text);
      if (calls.length === 1) throw new Error("model unavailable");
      return { text: A.text === a.text ? "bad JSON" : JSON.stringify(verdict) };
    },
  };
  assert.equal((await runSupersessionScan(options)).backfill.failed, 1);
  const first = supersessionMetrics(baseDir, "main").backfill;
  assert.equal(first.cursorAt, newer.createdAt);
  assert.equal(first.openFailures, 1);
  const retried = await runSupersessionScan(options);
  assert.equal(retried.backfill.failed, 1);
  assert.deepEqual(retried.backfill.invalidReasons, { not_json_no_object: 1 });
  await runSupersessionScan(options);
  await runSupersessionScan(options);
  assert.deepEqual(calls, [a.text, a.text, b.text]);
  const progress = supersessionMetrics(baseDir, "main").backfill;
  assert.equal(progress.openFailures, 0);
  assert.equal(progress.finalFailures, 1);
  assert.equal(progress.done, true);
});

test("durable progress and per-agent daily counters reach status and the dashboard", async () => {
  const baseDir = fixture();
  const store = openSupersessionStore(baseDir, "main", { write: true });
  store.saveBackfill("active", { eligibleRows: 9, checkedRows: 10, cursor: { createdAt: 100 }, done: false });
  store.close();
  const dir = supersessionDirectory(baseDir);
  const now = Date.now();
  assert.equal(reserveBackfillCall(dir, "worker", now, 2), true);
  assert.equal(reserveBackfillCall(dir, "main", now, 2), true);
  assert.equal(reserveBackfillCall(dir, "main", now, 2), false);
  const options = { namespace: "active", enabled: true };
  const status = supersessionMetrics(baseDir, "main", null, options);
  const summary = supersessionRecallSummary(baseDir, ["main", "worker"], options);
  assert.deepEqual(summary.byAgent[0].backfill, status.backfill);
  assert.match(renderStatus({ supersession: { mode: "on", ...status } }), /Backfill: 10 checked so far, 9 eligible, 1 calls today \(UTC\), cursor 1970-01-01T.*done no.*0 open \/ 0 final failures/);
  const projection = buildControlPlaneProjection({ config: { recall: { supersession: { mode: "on" } } }, supersessionRecall: summary });
  assert.deepEqual(projection.supersessionRecall.byAgent[0].backfill, status.backfill);
  const handler = createControlUiHttpHandler({ getProjection: async () => projection });
  const response = { setHeader() {}, end(body) { this.body = body; } };
  await handler({ method: "GET", url: "/plugins/memory-lancedb-namespaced/control" }, response);
  assert.match(response.body, /<td>10 checked, 9 eligible<\/td><td>1<\/td><td>1970-01-01T[^<]+<\/td><td>No<\/td><td>0 open \/ 0 final<\/td>/);
});

test("legacy verdict sources read as regular scan and migrate on the first write", async () => {
  const baseDir = fixture();
  const [a, b] = [row(100, 0.8), row(200, 1)];
  const store = openSupersessionStore(baseDir, "main", { write: true });
  store.record("", a, b, verdict, "test-model", 1000);
  const path = store.path;
  store.close();
  const legacy = new DatabaseSync(path);
  legacy.exec("ALTER TABLE verdicts DROP COLUMN source");
  legacy.close();
  const bytes = readFileSync(path);
  const report = await buildSupersessionReport({ base: baseDir, agent: "main", countsSource: "scan", sampleSource: "backfill" });
  assert.equal(report.countsByDay["1970-01-01"].ERSETZT, 1);
  assert.deepEqual(report.sample, []);
  assert.deepEqual(readFileSync(path), bytes);
  const migrated = openSupersessionStore(baseDir, "main", { write: true });
  try {
    assert.equal(migrated.links("", a.id, 0.9)[0].source, "scan");
  } finally {
    migrated.close();
  }
});

test("the operator estimate opens the configured namespace and never creates its absent sidecar", async () => {
  const { connect } = await import("@lancedb/lancedb");
  const root = fixture();
  const base = join(root, "active");
  const agentDir = join(base, "main");
  mkdirSync(agentDir, { recursive: true });
  const connection = await connect(agentDir);
  try {
    const table = await connection.createTable("memories", [row(100, 0.83), row(200, 1, { vector: [2, 0] }),
      row(250, 1, { sessionKey: "" }), row(300, 1, { status: "archived" }), row(350, 1, { id: "invalid" })]);
    table.close();
  } finally {
    connection.close();
  }
  const cfg = join(root, "config.json");
  writeFileSync(cfg, JSON.stringify({
    namespaces: { activeWriteNamespace: "active" }, recall: { supersession: { backfill: { maxCallsPerDay: 1 } } },
  }));
  const estimate = await buildSupersessionBackfillEstimate({ base, all: true, config: cfg });
  assert.deepEqual(readdirSync(base), ["main"]);
  const [agent] = estimate.agents;
  assert.equal(agent.namespace, "active");
  assert.equal(agent.assumedAnchor, true);
  assert.equal(agent.historicalRows, 5);
  assert.equal(agent.remainingBackfillRows, 3);
  assert.equal(agent.eligibleRows, 2);
  assert.equal(agent.pairsInBand, 1);
  assert.equal(agent.estimatedCalls, 1);
  assert.equal(agent.maxCallsPerDay, 1);
  assert.doesNotMatch(JSON.stringify(estimate), /Stand/);

  const sidecar = openSupersessionStore(base, "main", { write: true });
  sidecar.close();
  const writer = new DatabaseSync(sidecar.path);
  try {
    writer.exec("BEGIN EXCLUSIVE");
    const busy = await buildSupersessionBackfillEstimate({ base, all: true, config: cfg });
    assert.deepEqual(busy.agents, [{ agentId: "main", error: "sidecar_busy", cause: "sqlite_errcode=5" }]);
    writer.exec("COMMIT; DROP TABLE cursor");
    const failed = await buildSupersessionBackfillEstimate({ base, all: true, config: cfg });
    assert.deepEqual(failed.agents, [{ agentId: "main", error: "read_failed", cause: "sqlite_errcode=1" }]);
  } finally {
    writer.close();
  }
});

test("operator sidecar readers wait for a writer while the default reader fails immediately", async () => {
  const base = fixture();
  const store = openSupersessionStore(base, "main", { write: true });
  store.close();
  const readers = [
    () => dryRunSupersessionBackfill({ baseDir: base, agentId: "main", memoryCtx, config,
      countBackfill: () => 0, readBackfill: () => [] }),
    () => buildSupersessionReport({ base, agent: "main" }),
    () => ({ namespaces: supersessionBackfillProgress(base, "main", { timeoutMs: 5_000 }) }),
  ];
  for (const read of readers) {
    const writer = new Worker(`
      const { DatabaseSync } = require("node:sqlite");
      const { parentPort, workerData } = require("node:worker_threads");
      const db = new DatabaseSync(workerData);
      db.exec("BEGIN EXCLUSIVE");
      parentPort.postMessage("locked");
      parentPort.once("message", () => setTimeout(() => {
        db.exec("COMMIT");
        db.close();
      }, 100));
    `, { eval: true, workerData: store.path });
    try {
      assert.deepEqual(await once(writer, "message"), ["locked"]);
      const reader = openSupersessionStore(base, "main");
      try {
        const start = performance.now();
        assert.throws(() => reader.cursor(""), { code: "ERR_SQLITE_ERROR", errcode: 5 });
        assert.ok(performance.now() - start < 2000, "default reader must not use the operator timeout");
      } finally {
        reader.close();
      }
      writer.postMessage("release");
      assert.ok(await read());
    } finally {
      await writer.terminate();
    }
  }
});

test("the budget roster reserves space for unstarted agents and retries, and excludes finished and ineligible agents", async () => {
  const baseDir = fixture();
  for (const id of ["finished", "retry"]) {
    const store = openSupersessionStore(baseDir, id, { write: true });
    store.saveBackfill("active", { done: true });
    if (id === "retry") store.rememberBackfillFailure("active", "fixture-pair");
    store.close();
  }
  const checked = [];
  const agents = await openSupersessionBackfillAgents({
    baseDir, agentId: "main", namespace: "active", scheduled: ["finished", "empty", "new", "retry", "main"],
    backfill: { maxAgeDays: 0 }, now: 100,
    hasBackfillRows: async (id, window) => {
      checked.push(id);
      assert.equal(window.anchor.createdAt, 100);
      return id === "new";
    },
  });
  assert.deepEqual(checked, ["empty", "new"]);
  assert.deepEqual(agents, ["main", "new", "retry"]);
});

test("the UTC backfill cap is divided among open agents and unused shares are released", () => {
  const dir = supersessionDirectory(fixture(), true);
  const now = 0;
  const agents = ["worker", "main", "empty"];
  const reserve = (agent, time = now, roster = agents) => reserveBackfillCall(dir, agent, time, 4, roster);
  assert.equal(reserve("worker"), true);
  assert.equal(reserve("worker"), false);
  assert.equal(reserve("main"), true);
  assert.equal(reserve("main"), false);
  const open = ["worker", "main"];
  assert.equal(reserve("worker", now, open), true);
  assert.equal(reserve("worker", now, open), false);
  assert.equal(reserve("main", now, open), true);
  assert.equal(reserve("main", now, open), false);
  // With fewer calls than open agents the extra slots rotate each day.
  const moreAgents = ["a", "b", "c", "d", "e"];
  assert.equal(reserve("a", 86_400_000, moreAgents), false);
  assert.equal(reserve("e", 86_400_000, moreAgents), true);
});


test("operator estimate emits error types without printing invalid config contents", async () => {
  const base = fixture();
  const invalidConfig = join(base, "private-config.json");
  writeFileSync(invalidConfig, "unparseable confidential chat config");
  const errorPath = join(base, "cli.stderr");
  const stderr = openSync(errorPath, "w");
  try {
    const result = spawnSync(process.execPath, ["scripts/supersession-backfill.mjs", "--base", base, "--all",
      "--config", invalidConfig], { stdio: ["ignore", "ignore", stderr] });
    assert.equal(result.status, 1);
  } finally {
    closeSync(stderr);
  }
  const diagnostics = readFileSync(errorPath, "utf8");
  assert.match(diagnostics, /SyntaxError/);
  assert.doesNotMatch(diagnostics, /confidential chat/);
  mkdirSync(join(base, "main", "memories.lance"), { recursive: true });
  const { agents } = await buildSupersessionBackfillEstimate({ base, all: true });
  assert.equal(agents[0].error, "read_failed");
  assert.match(agents[0].cause, /Error/);
});

test("unused shares from an absent agent become available during the UTC day", () => {
  const dir = supersessionDirectory(fixture(), true);
  const agents = ["absent", "main", "worker"];
  const hour = 3_600_000;
  const reserve = (agent, slot) => reserveBackfillCall(dir, agent, slot * hour, 18, agents, 3);
  for (const agent of ["main", "worker"]) {
    for (let i = 0; i < 6; i++) assert.equal(reserve(agent, 18 + Math.floor(i / 3)), true);
    assert.equal(reserve(agent, 20), false);
  }
  assert.equal(reserve("main", 22), true);
  assert.equal(reserve("worker", 22), true);
  assert.equal(reserve("main", 22), true);
  assert.equal(reserve("worker", 22), false);
  for (let i = 0; i < 3; i++) assert.equal(reserve("worker", 23), true);
  assert.equal(reserve("main", 23), false);
});

test("forward and backfill stop before a model call that no longer fits their deadline", async () => {
  for (const backfill of [false, true]) {
    const baseDir = fixture();
    const [a, b, newer] = [row(100, 0.8), row(200, 0.85), row(300, 1)];
    const store = openSupersessionStore(baseDir, "main", { write: true });
    store.checkpoint("", { createdAt: 1, id: "" });
    store.close();
    let now = 1_000_000;
    const called = [];
    const result = await runSupersessionScan({
      baseDir, agentId: "main", namespace: "", memoryCtx, now: () => now,
      config: resolveSupersessionConfig({ mode: "on", jobTimeoutMs: backfill ? 60_000 : 12_000,
        backfill: { enabled: backfill, maxMsPerRun: 12_000 } }),
      readNewer: () => backfill ? [] : [newer],
      readBackfill: () => [newer],
      readOlder: () => [a, b],
      complete: async () => {
        called.push(now);
        now += 6500;
        return { text: JSON.stringify(verdict) };
      },
    });
    const stats = backfill ? result.backfill : result;
    assert.equal(stats.reason, "time_budget");
    assert.equal(stats.checked, 1);
    assert.equal(stats.failed, 0);
    assert.equal(called.length, 1);
    const after = openSupersessionStore(baseDir, "main");
    try {
      assert.equal(after.cursor("").createdAt, 1);
      if (backfill) assert.equal(after.backfill("").cursor, null);
    } finally { after.close(); }
  }
});

test("deadline cancellation leaves the retry open and does not charge the day's reservation", async () => {
  const baseDir = fixture();
  const [a, b] = [row(100, 0.8), row(200, 1)];
  const now = 1_000_000;
  const options = {
    baseDir, agentId: "main", namespace: "", memoryCtx, now: () => now,
    config: resolveSupersessionConfig({ mode: "on", backfill: { enabled: true, maxCallsPerDay: 2 } }),
    readNewer: () => [], readBackfill: () => [b], readOlder: () => [a],
    readBackfillPair: () => [a, b],
  };
  await runSupersessionScan({ ...options, complete: async () => ({ text: "invalid" }) });
  const controller = new AbortController();
  const canceled = await runSupersessionScan({ ...options, signal: controller.signal, complete: async () => {
    controller.abort();
    throw new Error("transport canceled");
  } });
  assert.equal(canceled.backfill.reason, "aborted");
  assert.equal(canceled.backfill.checked, 0);
  assert.equal(canceled.backfill.failed, 0);
  assert.equal(supersessionMetrics(baseDir, "main").backfill.openFailures, 1);
  const longVerdict = { ...verdict, reason: "Ausführliche Begründung.\n".repeat(16) };
  const resumed = await runSupersessionScan({ ...options, complete: async () => ({ text: JSON.stringify(longVerdict) }) });
  assert.equal(resumed.backfill.checked, 1);
  assert.equal(resumed.backfill.failed, 0);
  assert.equal(supersessionMetrics(baseDir, "main").backfill.finalFailures, 0);
});

test("failure causes are redacted and surfaced separately in the result, status and dashboard", async () => {
  const baseDir = fixture();
  const [a, b, c, forward, history] = [row(100, 0.8), row(200, 0.82), row(300, 0.85), row(400, 1), row(350, 1)];
  const store = openSupersessionStore(baseDir, "main", { write: true });
  store.checkpoint("", { createdAt: 1, id: "" });
  store.close();
  let called = 0;
  const result = await runSupersessionScan({
    baseDir, agentId: "main", namespace: "", memoryCtx, now: () => 1_000_000,
    config: resolveSupersessionConfig({ mode: "on", callTimeoutMs: 100, maxErrorRate: 1,
      backfill: { enabled: true, maxPairsPerRow: 3 } }),
    readNewer: () => [forward], readBackfill: () => [history], readOlder: () => [a, b, c],
    complete: async () => {
      switch (called++ % 3) {
        case 0: return { status: "failed", error: new Error("private provider content") };
        case 1: return { text: "private invalid output" };
        default: return new Promise(resolve => setTimeout(resolve, 125));
      }
    },
  });
  const expected = { timeout: 1, provider: 1, invalid: 1 };
  assert.deepEqual(result.failures, expected);
  assert.deepEqual(result.backfill.failures, expected);
  assert.deepEqual(result.invalidReasons, { not_json_no_object: 1 });
  assert.deepEqual(result.backfill.invalidReasons, { not_json_no_object: 1 });
  assert.doesNotMatch(JSON.stringify(result), /private/);
  const options = { enabled: true };
  const status = supersessionMetrics(baseDir, "main", null, options);
  assert.deepEqual(status.scan.failures, expected);
  assert.deepEqual(status.backfill.failures, expected);
  assert.match(renderStatus({ supersession: { mode: "on", ...status } }), /Scan.*timeout 1, provider 1, invalid 1/);
  assert.match(renderStatus({ supersession: { mode: "on", ...status } }), /Backfill.*timeout 1, provider 1, invalid 1/);
  const summary = supersessionRecallSummary(baseDir, ["main"], options);
  const projection = buildControlPlaneProjection({ config: { recall: { supersession: { mode: "on" } } }, supersessionRecall: summary });
  const handler = createControlUiHttpHandler({ getProjection: async () => projection });
  const response = { setHeader() {}, end(body) { this.body = body; } };
  await handler({ method: "GET", url: "/plugins/memory-lancedb-namespaced/control" }, response);
  assert.match(response.body, /Forward failures/);
  assert.match(response.body, /Backfill failures/);
  assert.equal([...response.body.matchAll(/timeout 1, provider 1, invalid 1/g)].length, 2);
});

test("crossing the scan or backfill deadline refunds the reservation and leaves the pair unjudged", async () => {
  for (const backfill of [false, true]) {
    const baseDir = fixture();
    const [older, newer] = [row(100, 0.8), row(200, 1)];
    const store = openSupersessionStore(baseDir, "main", { write: true });
    store.checkpoint("", { createdAt: 1, id: "" });
    store.close();
    let now = 1_000_000;
    const options = {
      baseDir, agentId: "main", namespace: "", memoryCtx, now: () => now,
      config: resolveSupersessionConfig({ mode: "on", maxCallsPerDay: 1, jobTimeoutMs: backfill ? 60_000 : 6_000,
        backfill: { enabled: backfill, maxCallsPerDay: 1, maxMsPerRun: 6_000 } }),
      readNewer: (cursor) => !backfill && cursor.createdAt < newer.createdAt ? [newer] : [],
      readBackfill: () => [newer],
      readOlder: () => [older],
    };
    const stats = result => backfill ? result.backfill : result;
    const canceled = stats(await runSupersessionScan({ ...options, complete: async () => {
      now += 6_000;
      return { text: JSON.stringify(verdict) };
    } }));
    assert.equal(canceled.reason, "aborted");
    assert.equal(canceled.checked, 0);
    assert.deepEqual(canceled.failures, { timeout: 0, provider: 0, invalid: 0 });
    const after = openSupersessionStore(baseDir, "main");
    try {
      assert.equal(after.hasJudgment("", older, newer), false);
      assert.equal(after.backfillFailureCounts("").openFailures, 0);
    } finally {
      after.close();
    }
    const next = stats(await runSupersessionScan({ ...options, complete: async () => ({ text: JSON.stringify(verdict) }) }));
    assert.equal(next.classes.ERSETZT, 1);
  }
});
