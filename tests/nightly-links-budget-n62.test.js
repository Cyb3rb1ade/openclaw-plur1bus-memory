import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { createJobRegistry } from "../engine/jobs/job-registry.js";
import { createMinimalMaintenance } from "../engine/recall/minimal-maintenance.js";
import { refreshAgentLens, runSemanticDiscoveryBatches, semanticLinksShare } from "../engine/runtime/semantic-discovery.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { buildSparseNeighborGraph } from "../lib/dreaming/rem-dream.js";
import { createStubHost } from "../lib/host-services.js";
import { cronOutput } from "../lib/job-output.js";
import { runClassifier } from "../lib/jobs/critical-classifier.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { semanticLensStorage } from "../lib/semantic-lens-index.js";
import { loadLensNeighbours } from "../lib/semantic-lens-writer.js";
import { readPlur1busStartNotice, writePlur1busStartNotice } from "../lib/setup/feature-profiles.js";
import { cosineSimilarityVec } from "../lib/text-utils.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "agent-a";
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const uuid = (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

/** Repeatable numbers in [-1, 1). */
function randomSource(seed) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 1_073_741_824 - 1;
  };
}

/** Unit vectors around a few centres, so that rows have near neighbours. */
function vectorSource(seed, dimensions = 8, spread = 0.25) {
  const random = randomSource(seed);
  const centres = Array.from({ length: 12 }, () => Array.from({ length: dimensions }, random));
  return () => {
    const centre = centres[Math.floor((random() + 1) * 6)];
    const vector = centre.map((value) => value + spread * random());
    const length = Math.hypot(...vector);
    return vector.map((value) => Math.fround(value / length));
  };
}

const row = (n, vector) => ({ id: uuid(n), type: "memory", vector, text: `memory number ${n}`, agentId, storedBy: agentId, scope: "agent-private", status: "active", createdAt: n });

/** A store whose every pass over the table takes `scanMs` on a clock of its own. */
function slowStore(rows, scanMs) {
  const store = {
    now: 0, scans: 0, rows, clock: () => store.now, logger: quiet,
    async *scanActiveBatches({ batchSize = 500 } = {}) {
      store.scans++;
      const batches = Math.ceil(rows.length / batchSize);
      for (let i = 0; i < rows.length; i += batchSize) {
        store.now += scanMs / batches;
        yield rows.slice(i, i + batchSize);
      }
    },
    // One search reads the table as well.
    async search() { store.now += scanMs; return []; },
  };
  return store;
}

function lensFixture(rows, scanMs = 1000) {
  const baseDbPath = makeTempDir("links-n62-");
  const requestContext = resolveMemoryRequestContext({ agentId, workspaceDir: makeTempDir("links-n62-ws-") });
  const db = slowStore(rows, scanMs);
  return {
    db, storage: semanticLensStorage(baseDbPath, requestContext),
    run: (options = {}) => refreshAgentLens({ db, baseDbPath, requestContext, clock: db.clock, ...options }),
    links: () => loadLensNeighbours(baseDbPath, requestContext),
  };
}

async function nights({ count, scanMs, rows: size, edits }) {
  const next = vectorSource(62);
  const rows = Array.from({ length: size }, (_, i) => row(i, next()));
  const f = lensFixture(rows, scanMs);
  const complete = [];
  for (let night = 0; night < count; night++) {
    const startedAt = f.db.now;
    const result = await f.run();
    const ms = f.db.now - startedAt;
    assert.ok(ms <= Math.max(180_000 + scanMs, 2 * scanMs) + 1, `night ${night} took ${ms} ms`);
    assert.equal(result.errors, 0);
    assert.ok(result.complete || result.processed >= 500, `night ${night} made too little progress`);
    complete.push(result.complete);
    for (let i = 0; i < 50 + (night * 37) % 151; i++) rows.push(row(rows.length, next()));
    // A changed vector also opens the memories again that had it as a neighbour.
    for (let i = 0; i < edits; i++) {
      const n = (night * 997 + i * 131) % rows.length;
      rows[n] = row(n, next());
    }
  }
  return { first: complete.indexOf(true), steady: complete.slice(complete.indexOf(true)).every(Boolean), published: existsSync(f.storage.path) };
}

test("a large agent gets its Lens within a few nights and keeps it, far inside the caller's 540 s", async () => {
  // 25 s per pass were measured for 5,450 memories on an overloaded machine.
  const { first, steady, published } = await nights({ count: 5, scanMs: 25_000, rows: 5450, edits: 40 });
  assert.ok(first >= 0 && first <= 2, `first complete on night ${first}`);
  assert.deepEqual([steady, published], [true, true]);
});

test("the Lens catches up even when one pass takes longer than the whole budget", async () => {
  const { first, steady, published } = await nights({ count: 9, scanMs: 200_000, rows: 1500, edits: 10 });
  assert.ok(first >= 0 && first <= 6, `first complete on night ${first}`);
  assert.deepEqual([steady, published], [true, true]);
});

test("time ends a run after a pass, the checkpoint keeps it and the next run goes on", async () => {
  const next = vectorSource(7);
  const f = lensFixture(Array.from({ length: 1200 }, (_, i) => row(i, next())));
  const first = await f.run({ budgetMs: 1 });
  assert.deepEqual([first.complete, first.processed, first.deferred, first.errors], [false, 500, 700, 0], "one pass always finishes");
  assert.equal(Object.keys(await f.links()).length, 500);
  assert.equal(existsSync(f.storage.path), false);
  const second = await f.run();
  assert.deepEqual([second.complete, second.processed, second.unchanged], [true, 700, 500]);
  assert.equal(existsSync(f.storage.path), true);
  assert.equal((await f.run({ budgetMs: 1 })).complete, true);
});

test("the shared pass finds the neighbours of a LanceDB search", async (t) => {
  const next = vectorSource(5);
  const f = lensFixture([]);
  const db = new MemoryDB(join(makeTempDir("links-n62-db-"), agentId), 8, quiet);
  t.after(() => db.shutdown());
  await db.init();
  const rows = Array.from({ length: 150 }, (_, i) => row(i, next()));
  rows.push({ ...row(300, rows[0].vector), status: "superseded" }, { ...row(301, rows[0].vector), epistemicStatus: "invalidated" });
  await db.table.add(rows.map((entry) => db.normalizeEntryForTable(entry)));
  assert.equal((await f.run({ db })).processed, 150);
  const links = await f.links();
  let found = 0;
  for (const { id, vector } of rows.slice(0, 40)) {
    const expected = (await db.search(vector, 15, 0.78)).filter((hit) => hit.entry.id !== id).slice(0, 5).map((hit) => hit.entry.id);
    // Equally distant hits have no order of their own.
    assert.deepEqual([...links[id].similar].sort(), expected.sort(), id);
    found += expected.length;
  }
  assert.ok(found > 80, `only ${found} neighbours`);
});

const policy = parseObsidianCommandPlan(["semantic-discovery", "confirm"], {
  memoryCtx: { agentId, workspaceIdentity: "workspace:v1:team", workspaceId: "workspace:v1:team" },
  baseDbPath: "/store", mode: "apply", dryRun: false, allowWrite: true, vaultConfirmed: true, actionConfirmed: true,
}).mutationPolicy;

test("the vault links stop on time too and finish in later runs", async () => {
  const next = vectorSource(3);
  const rows = Array.from({ length: 600 }, (_, i) => row(i, next()));
  const vault = makeTempDir("links-n62-vault-");
  const db = slowStore(rows, 60_000);
  const run = (options = {}) => runSemanticDiscoveryBatches({
    db, semVaultCfg: { vaultPath: vault, graphLinks: { semanticDiscovery: { batchSize: 100, maxPerRun: 600 } } },
    pool: {}, logger: quiet, defaultAgentId: agentId, mutationPolicy: policy, exportLens: false, clock: db.clock, ...options,
  });
  const entries = () => JSON.parse(readFileSync(join(vault, ".plur1bus", "link-index.json"), "utf8")).entries;
  const first = await run({ budgetMs: 200_000 });
  assert.ok(db.now <= 260_000, `took ${db.now} ms`);
  assert.equal(first.deadlineHit, true);
  assert.equal(first.errors, 0);
  assert.ok(first.processed >= 100 && first.processed < 600);
  assert.equal(Object.keys(entries()).length, first.processed, "what was not searched is not recorded as searched");
  let left = 5;
  for (; left > 0 && Object.keys(entries()).length < 600; left--) await run({ budgetMs: 200_000 });
  assert.ok(left > 0);
  assert.ok(Object.values(entries()).some((entry) => entry.similar.length > 0));
  assert.equal((await run()).deadlineHit, false);
});

test("a failed pass leaves its records open", async () => {
  const next = vectorSource(4);
  const vault = makeTempDir("links-n62-vault-");
  const db = slowStore(Array.from({ length: 3 }, (_, i) => row(i, next())), 0);
  const { scanActiveBatches } = db;
  const warnings = [];
  const run = () => runSemanticDiscoveryBatches({
    db, semVaultCfg: { vaultPath: vault }, pool: {}, logger: { ...quiet, warn: (line) => warnings.push(line) }, defaultAgentId: agentId, mutationPolicy: policy, exportLens: false,
  });
  db.scanActiveBatches = (options) => {
    if (db.scans > 0) throw new Error("memory number 1");
    return scanActiveBatches(options);
  };
  const failed = await run();
  assert.deepEqual([failed.processed, failed.errors], [0, 3]);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /memory number/);
  db.scanActiveBatches = scanActiveBatches;
  assert.equal((await run()).processed, 3);
});

test("every workspace of an agent gets a share of the time", () => {
  assert.equal(semanticLinksShare(0, 1, 0), 420_000);
  assert.equal(semanticLinksShare(0, 2, 180_000), 120_000);
  assert.equal(semanticLinksShare(0, 1, 500_000), 30_000);
});

function linksJob(db) {
  const host = createStubHost({ logger: quiet });
  const memoryCtx = resolveMemoryRequestContext({ agentId, workspaceDir: makeTempDir("links-n62-ws-") });
  const jobs = createJobRegistry({ host });
  jobs.bind("discover-semantic-links", createInternalJobBodies({
    cfg: {}, host, baseDbPath: makeTempDir("links-n62-"), obsidianBridgeCfg: { enabled: false },
    pool: { withDb: (_agent, fn) => fn(db) }, formatJsonCommandResult: (value) => ({ text: JSON.stringify(value) }),
  }));
  return (agent = agentId) => jobs.run("discover-semantic-links", agent, {
    input: { commandCtx: { agentId: agent }, memoryCtx: { ...memoryCtx, agentId: agent } },
  });
}

test("a partial Lens is a completed run that says what is left", async () => {
  const next = vectorSource(9, 4);
  const run = linksJob(slowStore(Array.from({ length: 5100 }, (_, i) => row(i, next())), 0));
  for (const [complete, deferred] of [[false, 100], [true, 0], [true, 0], [true, 0]]) {
    const result = await run();
    assert.equal(result.outcome, "completed", result.reason);
    const { lens, errors } = JSON.parse(cronOutput("discover-semantic-links", result.output).text);
    assert.deepEqual([lens.written, lens.complete, lens.deferred, errors], [true, complete, deferred, 0]);
  }
});

test("a second link build for the same agent is skipped while the first still runs", async () => {
  const next = vectorSource(11);
  const db = slowStore([row(1, next()), row(2, next())], 0);
  const { scanActiveBatches } = db;
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  db.scanActiveBatches = async function* (options) { await gate; yield* scanActiveBatches(options); };
  const run = linksJob(db);
  const first = run();
  const second = await run();
  assert.deepEqual([second.outcome, second.reason], ["skipped", "already_running"]);
  assert.equal(JSON.parse(cronOutput("discover-semantic-links", second.output).text).reason, "already_running");
  const other = run("agent-b");
  open();
  assert.equal((await first).outcome, "completed");
  assert.equal((await other).outcome, "completed");
  assert.equal((await run()).outcome, "completed");
});

test("the REM graph compares the candidates themselves", async () => {
  const next = vectorSource(13);
  // Some providers return vectors that are not of unit length.
  const rows = Array.from({ length: 200 }, (_, i) => row(i, next().map((value) => (i % 2 ? value : value * 3))));
  const edges = await buildSparseNeighborGraph(rows, { topK: 6, requestContext: resolveMemoryRequestContext({ agentId }) });
  const expected = rows.flatMap((a) => rows.filter((b) => b !== a)
    .map((b) => [`${a.id} ${b.id}`, cosineSimilarityVec(a.vector, b.vector)])
    .filter(([, similarity]) => similarity >= 0.82)
    .sort((x, y) => y[1] - x[1]).slice(0, 5).map(([pair]) => pair));
  assert.ok(expected.length > 400);
  assert.deepEqual(edges.map(({ source, target }) => `${source} ${target}`).sort(), expected.sort());
});

test("the critical classifier stops in time to deliver what it found", async () => {
  let now = 0;
  const typed = [];
  const cards = Array.from({ length: 100 }, (_, i) => ({ id: randomUUID(), content: `card ${i}`, createdAt: i, status: "active" }));
  const db = {
    findRecentUnclassified: async () => cards.filter((card) => !typed.includes(card.id)),
    updateCardType: async (_agent, id) => { typed.push(id); return { ok: true }; },
  };
  const run = () => runClassifier(db, agentId, {
    model: { complete: async () => { now += 20_000; return { text: "fakt" }; } }, statePath: makeTempDir("links-n62-critical-"),
    maxCardsPerRun: 100, clock: () => now, logger: quiet,
  });
  const first = await run();
  assert.ok(now <= 320_000, `took ${now} ms`);
  assert.equal(first.classified + first.skippedCap, 100);
  assert.equal(first.errors, 0);
  assert.equal(typed[0], cards[99].id);
  assert.equal((await run()).classified, first.classified);
});

test("the start notice of a short prompt stays pending until it is in the final text", async () => {
  const stateDir = makeTempDir("links-n62-state-");
  const hookCtx = { agentId, workspaceDir: makeTempDir("links-n62-ws-") };
  const maintain = createMinimalMaintenance({
    host: createStubHost({ logger: quiet }), stateDir, automaticWorkspacePolicyDecision: () => ({ allowed: true }),
    buildMaintenanceNudges: () => ({ knowledgeNudge: "", conflictNudge: "" }),
    resolveCommandLocaleRecall: () => ({ lang: "en", tone: "neutral" }),
  });
  const shown = async (opts) => (await maintain({ prompt: "ok" }, hookCtx, opts)).blocks.some((block) => block.name === "start");
  writePlur1busStartNotice(stateDir);

  assert.equal(await shown({ signal: AbortSignal.abort() }), true);
  assert.ok(readPlur1busStartNotice(stateDir), "an aborted turn does not use it up");
  const presentations = [];
  assert.equal(await shown({ presentations }), true);
  assert.ok(readPlur1busStartNotice(stateDir), "the caller decides whether it was shown");
  presentations[0].record();
  assert.equal(readPlur1busStartNotice(stateDir), null);

  writePlur1busStartNotice(stateDir);
  assert.equal(await shown(), true);
  assert.equal(await shown(), false, "without a caller that reports back it is shown once");
});
