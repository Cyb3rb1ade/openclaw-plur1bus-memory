import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { makeTempDir } from "./helpers/temp-dir.js";
import { SCENARIOS } from "./fixtures/golden-prefix/scenarios.js";
import { FROZEN_NOW, runScenario } from "./helpers/golden-prefix-driver.js";
import { openSupersessionStore, supersessionHash } from "../lib/supersession-store.js";
import {
  applySupersession,
  hasChangeOrHistoryCue,
  resolveSupersessionConfig,
} from "../lib/supersession-recall.js";
import { formatRelevantMemoriesContext } from "../lib/relevant-memory-context.js";

const agentId = "golden-agent";
const sessionKey = `agent:${agentId}:telegram:default:direct:42`;
const memoryCtx = { agentId };

function makeRow(createdAt, text, overrides = {}) {
  return {
    id: randomUUID(),
    text,
    category: "fact",
    createdAt,
    status: "active",
    origin: "dm",
    sourceMessageRole: "user",
    sessionKey,
    agentId,
    storedBy: agentId,
    scope: "agent-private",
    ...overrides,
  };
}

function makeScenario({ prompt, memories, topics, verdicts, config = {}, extraSetup } = {}) {
  const base = SCENARIOS.find(s => s.name === "recall-basic");
  const fields = { status: "active", origin: "dm", sourceMessageRole: "user", sessionKey };
  return {
    ...base,
    name: "supersession-relations-7221",
    config: {
      recall: {
        canonicalFirst: false,
        maxPromptMemories: 1,
        globalInjectMaxChars: 17_000,
        decisionTrace: { enabled: false },
        semanticCompression: { enabled: false },
        chronologicalGrouping: false,
        relativeFreshness: false,
        fullTextMaxChars: 2000,
        supersession: { mode: "on", timeoutMs: 2000, maxInserted: 2, ...config },
      },
    },
    topics,
    memories: memories.map(m => ({ ...m, fields: { ...fields, ...(m.fields || {}) } })),
    event: { ...base.event, prompt, messages: [{ role: "user", content: prompt }], sessionKey },
    ctx: { ...base.ctx, sessionKey },
    verdicts,
    extraSetup,
  };
}

async function runE2E({ prompt, memories, topics, verdicts, config = {}, limit = 1 }) {
  const scenario = makeScenario({ prompt, memories, topics, verdicts, config });
  const toolOutputs = [];
  const block = await runScenario(scenario, {
    async prepare({ baseDbPath, db, tools, workspaceDir }) {
      const sidecar = openSupersessionStore(baseDbPath, agentId, { write: true });
      try {
        for (const v of verdicts) {
          const older = await db.getById(v.olderId);
          const newer = await db.getById(v.newerId);
          sidecar.record("", older, newer, { relation: v.relation, confidence: v.confidence ?? 0.95 }, "test-model", v.at ?? Date.now());
        }
      } finally {
        sidecar.close();
      }
      const registered = tools({ ...scenario.ctx, workspaceDir });
      for (const name of ["memory_recall", "memory_search"]) {
        const tool = registered.find(item => item.name === name);
        const result = await tool.execute("test", { query: prompt, limit, full_text: true });
        toolOutputs.push(result.content[0].text);
      }
    },
  });
  return { block, toolOutputs };
}

test("hasChangeOrHistoryCue detects DE/EN change cues and avoids present-tense spam", () => {
  for (const q of [
    "Was galt vorher beim Deployment?",
    "Was hat sich geändert?",
    "Wie war das früher eingerichtet?",
    "Was war ursprünglich geplant?",
    "Gab es einen Wechsel beim Provider?",
    "Vor dem Umbau im Oktober",
    "Welche Änderung wurde gemacht?",
    "What was the previous value?",
    "How did it work before?",
    "What was originally configured?",
    "What changed last week?",
    "What did we used to run?",
    "Prior database host?",
  ]) {
    assert.equal(hasChangeOrHistoryCue(q), true, `expected cue in: ${q}`);
  }
  for (const q of [
    "Wie weit ist das Projekt Aurora?",
    "Welcher Port ist aktuell konfiguriert?",
    "Wo wohnt Max?",
    "What is the current server port?",
    "Who owns the deployment script?",
    "",
    "   ",
    null,
    undefined,
  ]) {
    assert.equal(hasChangeOrHistoryCue(q), false, `unexpected cue in: ${q}`);
  }
});

test("resolveSupersessionConfig validates and defaults predecessorMode, includeContradictions, includeSupplements", () => {
  const def = resolveSupersessionConfig();
  assert.equal(def.predecessorMode, "auto");
  assert.equal(def.includeContradictions, true);
  assert.equal(def.includeSupplements, true);

  const custom = resolveSupersessionConfig({
    predecessorMode: "always",
    includeContradictions: false,
    includeSupplements: false,
  });
  assert.equal(custom.predecessorMode, "always");
  assert.equal(custom.includeContradictions, false);
  assert.equal(custom.includeSupplements, false);

  const invalid = resolveSupersessionConfig({
    predecessorMode: "bogus",
    includeContradictions: "yes",
    includeSupplements: 0,
  });
  assert.equal(invalid.predecessorMode, "auto");
  assert.equal(invalid.includeContradictions, true);
  assert.equal(invalid.includeSupplements, true);
});

test("backward ERSETZT inserts and marks immediate predecessor on DE/EN history queries without spamming normal queries", async () => {
  const baseDir = makeTempDir("sup-rel-pred-");
  const a = makeRow(FROZEN_NOW - 2 * 86_400_000, "Der Server lief früher auf Port 3000.");
  const b = makeRow(FROZEN_NOW - 1 * 86_400_000, "Der Server läuft jetzt auf Port 8080.");
  const store = openSupersessionStore(baseDir, agentId, { write: true });
  store.record("", a, b, { relation: "ERSETZT", confidence: 0.95 }, "test-model", 1000);
  store.close();

  const rows = new Map([[a.id, a], [b.id, b]]);
  const baseline = [{ entry: b, score: 0.9 }];
  const baseOpts = {
    baseDir,
    agentId,
    memoryCtx,
    sessionKey,
    namespace: "",
    withReader: fn => fn(id => rows.get(id)),
    logger: { debug() {} },
  };

  // Mode auto + present-tense query -> no predecessor inserted.
  const autoPresent = await applySupersession(baseline, {
    ...baseOpts,
    query: "Auf welchem Port läuft der Server?",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000 }),
  });
  assert.strictEqual(autoPresent.results, baseline);
  assert.equal(autoPresent.inserted, 0);
  assert.equal(autoPresent.marked, 0);

  // Mode auto + DE change query -> predecessor A inserted after B and marked superseded by B.
  const autoDe = await applySupersession(baseline, {
    ...baseOpts,
    query: "Was galt vorher beim Server-Port?",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000 }),
  });
  assert.equal(autoDe.inserted, 1);
  assert.equal(autoDe.marked, 1);
  assert.deepEqual(autoDe.results.map(r => r.entry.id), [b.id, a.id]);
  assert.equal(autoDe.results[1].source, "supersession-predecessor");
  assert.deepEqual(autoDe.results[1].replacement, { id: b.id, createdAt: b.createdAt });

  // Mode auto + EN change query -> predecessor A inserted and marked.
  const autoEn = await applySupersession(baseline, {
    ...baseOpts,
    query: "What changed with the port before?",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000 }),
  });
  assert.deepEqual(autoEn.results.map(r => r.entry.id), [b.id, a.id]);
  assert.equal(autoEn.results[1].replacement.id, b.id);

  // Mode always + present-tense query -> predecessor A inserted.
  const always = await applySupersession(baseline, {
    ...baseOpts,
    query: "Welcher Port gilt?",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, predecessorMode: "always" }),
  });
  assert.deepEqual(always.results.map(r => r.entry.id), [b.id, a.id]);

  // Mode off + change query -> no predecessor inserted.
  const off = await applySupersession(baseline, {
    ...baseOpts,
    query: "Was galt vorher?",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, predecessorMode: "off" }),
  });
  assert.strictEqual(off.results, baseline);

  // If A is already in baseline, do not duplicate A; forward ERSETZT marks A.
  const bothPresent = await applySupersession([baseline[0], { entry: a, score: 0.7 }], {
    ...baseOpts,
    query: "Was galt vorher?",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000 }),
  });
  assert.equal(bothPresent.inserted, 0);
  assert.deepEqual(bothPresent.results.map(r => r.entry.id), [b.id, a.id]);
  assert.equal(bothPresent.results[1].replacement.id, b.id);
});

test("e2e prompt and tools render backward ERSETZT predecessor and WIDERSPRICHT conflict markers", async () => {
  const olderId = "11111111-1111-4111-8111-111111111111";
  const newerId = "22222222-2222-4222-8222-222222222222";
  const oldText = "Der Dienst nutzt ursprünglich Port 3000.";
  const newText = "Der Dienst nutzt jetzt Port 8080.";
  const predPrompt = "Welcher Port galt vorher beim Dienst?";

  const predRun = await runE2E({
    prompt: predPrompt,
    memories: [
      { id: olderId, text: oldText, ageDays: 3, category: "fact" },
      { id: newerId, text: newText, ageDays: 1, category: "fact" },
    ],
    topics: { [oldText]: "old-topic", [newText]: "cur-topic", [predPrompt]: "cur-topic" },
    verdicts: [{ olderId, newerId, relation: "ERSETZT", confidence: 0.95 }],
  });
  assert.ok(predRun.block.indexOf(newerId) >= 0);
  assert.ok(predRun.block.indexOf(newerId) < predRun.block.indexOf(olderId));
  assert.match(predRun.block, new RegExp(`id="${olderId}"[^>]*supersession="überholt durch Stand vom 14\\.01\\.2026"`));
  for (const out of predRun.toolOutputs) {
    assert.match(out, /früherer Stand/);
    assert.match(out, /überholt durch Stand vom 14\.01\.2026/);
  }

  // WIDERSPRICHT: older hit retrieves newer contradicting counterpart and marks both.
  const c1Id = "33333333-3333-4333-8333-333333333333";
  const c2Id = "44444444-4444-4444-8444-444444444444";
  const c1Text = "Das Meeting findet jeden Dienstag um 10 Uhr statt.";
  const c2Text = "Das Meeting wurde dauerhaft auf Freitag 14 Uhr gelegt.";
  const cPrompt = "Wann ist das Meeting?";
  const contraRun = await runE2E({
    prompt: cPrompt,
    memories: [
      { id: c1Id, text: c1Text, ageDays: 3, category: "fact" },
      { id: c2Id, text: c2Text, ageDays: 1, category: "fact" },
    ],
    topics: { [c1Text]: "meet-a", [c2Text]: "meet-b", [cPrompt]: "meet-a" },
    verdicts: [{ olderId: c1Id, newerId: c2Id, relation: "WIDERSPRICHT", confidence: 0.94 }],
  });
  assert.match(contraRun.block, new RegExp(`id="${c1Id}"[^>]*conflict="widerspricht Stand vom 14\\.01\\.2026"`));
  assert.match(contraRun.block, new RegExp(`id="${c2Id}"[^>]*conflict="widerspricht Stand vom 12\\.01\\.2026"`));
  for (const out of contraRun.toolOutputs) {
    assert.match(out, /widersprüchlicher Stand/);
    assert.match(out, /widerspricht Stand vom 14\.01\.2026/);
    assert.match(out, /widerspricht Stand vom 12\.01\.2026/);
  }
});

test("WIDERSPRICHT renders conflict attribute only when counterpart is present in the rendered block", async () => {
  const baseDir = makeTempDir("sup-rel-conflict-vis-");
  const m1 = makeRow(FROZEN_NOW - 2 * 86_400_000, "Tarif A kostet 19 Euro.");
  const m2 = makeRow(FROZEN_NOW - 1 * 86_400_000, "Tarif A kostet 29 Euro.");
  const store = openSupersessionStore(baseDir, agentId, { write: true });
  store.record("", m1, m2, { relation: "WIDERSPRICHT", confidence: 0.96 }, "test-model", 1000);
  store.close();

  const rows = new Map([[m1.id, m1], [m2.id, m2]]);
  const baseline = [{ entry: m1, score: 0.9 }];
  const opts = {
    baseDir,
    agentId,
    memoryCtx,
    sessionKey,
    namespace: "",
    withReader: fn => fn(id => rows.get(id)),
    logger: { debug() {} },
  };

  // maxInserted: 0 and m2 not in baseline -> m1 must NOT get conflictWith.
  const noSlot = await applySupersession(baseline, {
    ...opts,
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, maxInserted: 0 }),
  });
  assert.equal(noSlot.inserted, 0);
  assert.equal(noSlot.marked, 0);
  assert.equal(noSlot.results[0].conflictWith, undefined);

  // Reverse direction (m2 in baseline, m1 inserted): both marked symmetrically.
  const rev = await applySupersession([{ entry: m2, score: 0.9 }], {
    ...opts,
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, maxInserted: 1 }),
  });
  assert.equal(rev.inserted, 1);
  assert.equal(rev.marked, 2);
  assert.equal(rev.results[0].conflictWith.id, m1.id);
  assert.equal(rev.results[1].conflictWith.id, m2.id);

  // formatRelevantMemoriesContext guard: missing counterpart or truncation removes dangling conflict=.
  const missingCounterpartBlock = formatRelevantMemoriesContext([
    { id: m1.id, category: "fact", source: "dm", display: m1.text, createdAt: m1.createdAt, conflictWith: { id: m2.id, createdAt: m2.createdAt } },
  ]);
  assert.doesNotMatch(missingCounterpartBlock, /conflict=/);

  const fullBlock = formatRelevantMemoriesContext([
    { id: m1.id, category: "fact", source: "dm", display: m1.text, createdAt: m1.createdAt, conflictWith: { id: m2.id, createdAt: m2.createdAt } },
    { id: m2.id, category: "fact", source: "dm", display: `${m2.text} ${"Extra ".repeat(40)}`, createdAt: m2.createdAt, conflictWith: { id: m1.id, createdAt: m1.createdAt } },
  ]);
  assert.match(fullBlock, new RegExp(`id="${m1.id}"[^>]*conflict="widerspricht Stand vom`));
  assert.match(fullBlock, new RegExp(`id="${m2.id}"[^>]*conflict="widerspricht Stand vom`));

  const clippedBlock = formatRelevantMemoriesContext([
    { id: m1.id, category: "fact", source: "dm", display: m1.text, createdAt: m1.createdAt, conflictWith: { id: m2.id, createdAt: m2.createdAt } },
    { id: m2.id, category: "fact", source: "dm", display: `${m2.text} ${"Extra ".repeat(40)}`, createdAt: m2.createdAt, conflictWith: { id: m1.id, createdAt: m1.createdAt } },
  ], { maxTotalChars: fullBlock.indexOf(m2.id) + 120 });
  assert.ok(clippedBlock.includes(m1.id));
  assert.ok(!clippedBlock.includes(m2.id));
  assert.doesNotMatch(clippedBlock, /conflict=/);
});

test("newer UNABHÄNGIG or low-confidence verdicts cleanly override earlier ERSETZT, WIDERSPRICHT, and ERGÄNZT", async () => {
  const baseDir = makeTempDir("sup-rel-override-");
  const a = makeRow(100, "Alter Fakt A");
  const b = makeRow(200, "Neuer Fakt B");
  const c = makeRow(300, "Konflikt Fakt C");
  const d = makeRow(400, "Zusatz Fakt D");
  const store = openSupersessionStore(baseDir, agentId, { write: true });
  store.record("", a, b, { relation: "ERSETZT", confidence: 0.96 }, "m1", 1000);
  store.record("", a, b, { relation: "UNABHÄNGIG", confidence: 0.99 }, "m1", 1001);
  store.record("", b, c, { relation: "WIDERSPRICHT", confidence: 0.96 }, "m1", 1002);
  store.record("", b, c, { relation: "UNABHÄNGIG", confidence: 0.92 }, "m1", 1003);
  store.record("", b, d, { relation: "ERGÄNZT", confidence: 0.97 }, "m1", 1004);
  store.record("", b, d, { relation: "ERGÄNZT", confidence: 0.55 }, "m1", 1005);

  assert.deepEqual(store.links("", a.id, 0.9), []);
  assert.deepEqual(store.predecessors("", b.id, 0.9), []);
  assert.deepEqual(store.relatedLinks("", b.id, 0.9), []);
  store.close();

  const rows = new Map([[a.id, a], [b.id, b], [c.id, c], [d.id, d]]);
  const baseline = [{ entry: b, score: 0.9 }];
  let readerCalls = 0;
  const res = await applySupersession(baseline, {
    baseDir,
    agentId,
    memoryCtx,
    sessionKey,
    namespace: "",
    query: "Was galt vorher?",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, predecessorMode: "always" }),
    withReader: fn => { readerCalls++; return fn(id => rows.get(id)); },
  });
  assert.equal(readerCalls, 0);
  assert.strictEqual(res.results, baseline);
});

test("hash mismatch, ACL denial, foreign chat, expired row, and BRANCH_LIMIT block unsafe edges", async () => {
  const baseDir = makeTempDir("sup-rel-guards-");
  const anchor = makeRow(200, "Aktuelle Konfiguration im Hauptchat.");
  const stale = makeRow(100, "Alte Konfiguration vor Änderung.");
  const wrongOwner = makeRow(150, "Fremder Owner", { scope: "user", ownerUserId: "user:v1:telegram:999" });
  const foreignChat = makeRow(250, "Anderer Chat", { sessionKey: sessionKey.replace("42", "43") });
  const expiredRow = makeRow(300, "Abgelaufener Eintrag", { expiresAt: 1000 });

  const store = openSupersessionStore(baseDir, agentId, { write: true });
  store.record("", stale, anchor, { relation: "ERSETZT", confidence: 0.95 }, "m1", 1000);
  store.record("", wrongOwner, anchor, { relation: "WIDERSPRICHT", confidence: 0.95 }, "m1", 1001);
  store.record("", anchor, foreignChat, { relation: "WIDERSPRICHT", confidence: 0.95 }, "m1", 1002);
  store.record("", anchor, expiredRow, { relation: "ERGÄNZT", confidence: 0.95 }, "m1", 1003);
  store.close();

  const editedStale = { ...stale, text: "Text wurde nachträglich editiert" };
  const rows = new Map([
    [anchor.id, anchor],
    [stale.id, editedStale],
    [wrongOwner.id, wrongOwner],
    [foreignChat.id, foreignChat],
    [expiredRow.id, expiredRow],
  ]);
  const baseline = [{ entry: anchor, score: 0.9 }];
  const res = await applySupersession(baseline, {
    baseDir,
    agentId,
    memoryCtx,
    sessionKey,
    namespace: "",
    query: "Was galt vorher?",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, predecessorMode: "always", maxInserted: 5 }),
    withReader: fn => fn(id => rows.get(id)),
    logger: { debug() {} },
  });
  assert.equal(res.inserted, 0);
  assert.equal(res.marked, 0);
  assert.strictEqual(res.results, baseline);

  // BRANCH_LIMIT (> 16 edges on one node) fails closed to baseline.
  const branchDir = makeTempDir("sup-rel-branch-");
  const hub = makeRow(100, "Hub");
  const branchStore = openSupersessionStore(branchDir, agentId, { write: true });
  const branchRows = new Map([[hub.id, hub]]);
  for (let i = 0; i < 17; i++) {
    const leaf = makeRow(200 + i, `Zusatz ${i}`);
    branchRows.set(leaf.id, leaf);
    branchStore.record("", hub, leaf, { relation: "ERGÄNZT", confidence: 0.95 }, "m1", 2000 + i);
  }
  branchStore.close();
  const branchRes = await applySupersession([{ entry: hub, score: 0.9 }], {
    baseDir: branchDir,
    agentId,
    memoryCtx,
    sessionKey,
    namespace: "",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000 }),
    withReader: fn => fn(id => branchRows.get(id)),
    logger: { debug() {} },
  });
  assert.strictEqual(branchRes.results.length, 1);
  assert.equal(branchRes.inserted, 0);
});

test("ERGÄNZT fills only remaining maxInserted slots after ERSETZT and WIDERSPRICHT without displacing base hits", async () => {
  const baseDir = makeTempDir("sup-rel-priority-");
  const hit1 = makeRow(100, "Basis-Treffer 1");
  const hit2 = makeRow(200, "Basis-Treffer 2");
  const sup1 = makeRow(150, "Ergänzung zu Treffer 1");
  const rep2 = makeRow(300, "Ersatz für Treffer 2");
  const con1 = makeRow(180, "Widerspruch zu Treffer 1");

  const store = openSupersessionStore(baseDir, agentId, { write: true });
  // Bidirectional ERGÄNZT: sup1 -> hit1 (hit1 is newer).
  store.record("", hit1, sup1, { relation: "ERGÄNZT", confidence: 0.98 }, "m1", 1000);
  store.record("", hit2, rep2, { relation: "ERSETZT", confidence: 0.94 }, "m1", 1001);
  store.record("", hit1, con1, { relation: "WIDERSPRICHT", confidence: 0.95 }, "m1", 1002);
  store.close();

  const rows = new Map([[hit1.id, hit1], [hit2.id, hit2], [sup1.id, sup1], [rep2.id, rep2], [con1.id, con1]]);
  const baseline = [{ entry: hit1, score: 0.95 }, { entry: hit2, score: 0.9 }];
  const baseOpts = {
    baseDir,
    agentId,
    memoryCtx,
    sessionKey,
    namespace: "",
    withReader: fn => fn(id => rows.get(id)),
    logger: { debug() {} },
  };

  // maxInserted = 1: ERSETZT on hit2 takes priority over WIDERSPRICHT and ERGÄNZT on hit1.
  const cap1 = await applySupersession(baseline, {
    ...baseOpts,
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, maxInserted: 1 }),
  });
  assert.equal(cap1.inserted, 1);
  assert.deepEqual(cap1.results.map(r => r.entry.id), [hit1.id, rep2.id, hit2.id]);
  assert.equal(cap1.results[0].conflictWith, undefined);
  assert.equal(cap1.results[2].replacement.id, rep2.id);

  // maxInserted = 2: ERSETZT (rep2) + WIDERSPRICHT (con1) take both slots; ERGÄNZT (sup1) still waits.
  const cap2 = await applySupersession(baseline, {
    ...baseOpts,
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, maxInserted: 2 }),
  });
  assert.equal(cap2.inserted, 2);
  assert.deepEqual(cap2.results.map(r => r.entry.id), [hit1.id, con1.id, rep2.id, hit2.id]);
  assert.equal(cap2.results[0].conflictWith.id, con1.id);
  assert.equal(cap2.results[1].conflictWith.id, hit1.id);

  // maxInserted = 3: remaining third slot is filled by ERGÄNZT (sup1) with source supersession-supplement.
  const cap3 = await applySupersession(baseline, {
    ...baseOpts,
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, maxInserted: 3 }),
  });
  assert.equal(cap3.inserted, 3);
  assert.deepEqual(cap3.results.map(r => r.entry.id), [hit1.id, con1.id, sup1.id, rep2.id, hit2.id]);
  assert.equal(cap3.results[2].source, "supersession-supplement");

  // includeSupplements: false suppresses ERGÄNZT even when slots are available.
  const noSup = await applySupersession(baseline, {
    ...baseOpts,
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, maxInserted: 3, includeSupplements: false }),
  });
  assert.equal(noSup.inserted, 2);
  assert.deepEqual(noSup.results.map(r => r.entry.id), [hit1.id, con1.id, rep2.id, hit2.id]);

  // includeContradictions: false suppresses WIDERSPRICHT and frees slot 2 for ERGÄNZT.
  const noCon = await applySupersession(baseline, {
    ...baseOpts,
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, maxInserted: 2, includeContradictions: false }),
  });
  assert.equal(noCon.inserted, 2);
  assert.deepEqual(noCon.results.map(r => r.entry.id), [hit1.id, sup1.id, rep2.id, hit2.id]);
  assert.equal(noCon.results[1].source, "supersession-supplement");

  // Shadow mode keeps baseline results unchanged while reporting planned counts.
  const shadow = await applySupersession(baseline, {
    ...baseOpts,
    config: resolveSupersessionConfig({ mode: "shadow", maxInserted: 3 }),
  });
  assert.strictEqual(shadow.results, baseline);
  assert.equal(shadow.inserted, 3);
});

test("ERGÄNZT works in both directions and returns updated results even when marked is 0", async () => {
  const baseDir = makeTempDir("sup-rel-sup-dir-");
  const older = makeRow(100, "Teil 1 der Notiz");
  const newer = makeRow(200, "Teil 2 der Notiz");
  const store = openSupersessionStore(baseDir, agentId, { write: true });
  store.record("", older, newer, { relation: "ERGÄNZT", confidence: 0.95 }, "m1", 1000);
  store.close();
  const rows = new Map([[older.id, older], [newer.id, newer]]);
  const opts = {
    baseDir,
    agentId,
    memoryCtx,
    sessionKey,
    namespace: "",
    config: resolveSupersessionConfig({ mode: "on", timeoutMs: 2000, maxInserted: 1 }),
    withReader: fn => fn(id => rows.get(id)),
  };

  // Forward (older -> newer)
  const fwd = await applySupersession([{ entry: older, score: 0.9 }], opts);
  assert.equal(fwd.marked, 0);
  assert.equal(fwd.inserted, 1);
  assert.deepEqual(fwd.results.map(r => r.entry.id), [older.id, newer.id]);
  assert.equal(fwd.results[1].source, "supersession-supplement");

  // Backward (newer -> older)
  const bwd = await applySupersession([{ entry: newer, score: 0.9 }], opts);
  assert.equal(bwd.marked, 0);
  assert.equal(bwd.inserted, 1);
  assert.deepEqual(bwd.results.map(r => r.entry.id), [newer.id, older.id]);
  assert.equal(bwd.results[1].source, "supersession-supplement");
});
