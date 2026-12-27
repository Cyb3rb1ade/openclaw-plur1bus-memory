/**
 * Regression 11.12.2026: knowledge_update ran into its token limit every night,
 * the answer was cut mid-line ("- **2026-"), was written over KNOWLEDGE.md and
 * the memories still counted as promoted. Now: budget for the real ratio, a
 * truncated answer is discarded, and a memory counts only when it is in the body.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { registerMemoryTools } from "../adapter/openclaw/register-tools.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { readKnowledgePending, trackKnowledgePending } from "../engine/knowledge/knowledge-pending.js";
import { createMemoryTools } from "../engine/tools/memory-tools.js";
import { createStubHost } from "../lib/host-services.js";
import { channelIdentityUserPrincipal } from "../lib/memory-request-context.js";
import { hashEmbedder } from "./helpers/hash-embedder.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "curator";
const owner = {
  agentId,
  sessionKey: "agent:curator:telegram:default:direct:42",
  messageChannel: "telegram",
  agentAccountId: "default",
  requesterSenderId: "42",
  nativeChannelId: "42",
};
void channelIdentityUserPrincipal;

const isCompaction = (p) => p.messages[0].role === "system" && p.messages[0].content.includes("You maintain a knowledge file");
const CARD_A = "Hetzner Falkenstein Migration abgeschlossen am 2026-12-05, Budget 450 Euro, Ansprechpartner Meier.";
const CARD_B = "Wartungsfenster Sonntag 03:00 Uhr, Rechnung Nummer 98765 bezahlt, Lieferant Schneider Logistik.";

function cardLines(params) {
  const prompt = params.messages[0].content;
  return [...prompt.matchAll(/^- category=[^\n]*?: (.+)$/gm)].map((m) => m[1]);
}
function currentBodyOf(params) {
  const prompt = params.messages[0].content;
  const prefix = "Current KNOWLEDGE.md body (empty = not yet created):\n";
  const start = prompt.indexOf(prefix) + prefix.length;
  return prompt.slice(start, prompt.indexOf("\n\nNew memories to integrate"));
}

// Keep the original refusal and pre-pass cases at their historical cap.
function fixture(t, { initialBody, maxPromotions, budget = { knowledgeMaxTokens: 16_000 }, current, llmRouter, timezone } = {}) {
  const stateDir = makeTempDir("ku-trunc-state-");
  const workspaceDir = makeTempDir("ku-trunc-ws-");
  const calls = [];
  const warnings = [];
  const state = { behavior: null };
  const host = createStubHost({
    stateDir,
    logger: { warn: (l) => warnings.push(l), debug() {}, info() {} },
    config: () => ({ channels: { telegram: { allowFrom: ["42"] } } }),
    runtime: { config: { current }, llm: {
      async complete(params) {
        calls.push(params);
        const out = state.behavior ? await state.behavior(params) : { text: currentBodyOf(params) + "\n" + cardLines(params).join("\n") };
        return { model: "test", provider: "test", ...out };
      },
    } },
  });
  const engine = createEngine(host, {
    security: { requireModelDestructiveConfirmation: false }, // exercise direct-mode write and retry semantics
    baseDbPath: join(stateDir, "db"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false,
    neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    dreaming: { enabled: false }, skillMiner: { enabled: false },
    merging: { enabled: false, autoApply: false },
    ...(llmRouter ? { llmRouter } : {}),
    ...(timezone ? { timezone } : {}),
    schicht15: { enabled: true, ...budget, ...(maxPromotions ? { maxPromotionsPerRun: maxPromotions } : {}) },
  }, { internals: { embeddings: hashEmbedder() } });
  t.after(() => engine.close());
  const internals = internalsOf(engine);
  const rows = new Map();
  const db = {
    init: async () => true,
    table: { query: () => ({ where: (where) => ({
      toArray: async () => [...rows.values()].filter((row) => where.includes(`'${row.id}'`)),
    }) }) },
    findSimilar: async () => [], findMergeCandidate: async () => null,
    getById: async (id) => rows.get(id), store: async (row) => rows.set(row.id, row),
  };
  t.mock.method(internals.pool, "withWriteDb", async (_a, fn) => fn(db));
  t.mock.method(internals.pool, "withAuthoritativeReadDb", async (_a, fn) => fn(db));
  let factory;
  registerMemoryTools({
    ...internals.toolContext,
    toolFactory: createMemoryTools(internals.toolContext),
    api: { on() {}, registerTool: (registered) => { factory = registered; } },
  });
  const knowledgePath = join(workspaceDir, "memory", "KNOWLEDGE.md");
  if (initialBody !== undefined) {
    mkdirSync(dirname(knowledgePath), { recursive: true });
    writeFileSync(knowledgePath, initialBody);
  }
  const statePath = join(workspaceDir, "run-state.json");
  return {
    calls, warnings, state, knowledgePath, statePath, workspaceDir,
    seed(text) {
      const row = { id: randomUUID(), agentId, text, scope: "agent-private", category: "fact", importance: 0.8 };
      rows.set(row.id, row);
      trackKnowledgePending(workspaceDir, { memoryId: row.id, sourceAgent: agentId });
      return row.id;
    },
    queue: () => readKnowledgePending(workspaceDir).pending,
    read: () => (existsSync(knowledgePath) ? readFileSync(knowledgePath, "utf8") : null),
    runState: () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null),
    run: () => factory({ ...owner, workspaceDir }).find((i) => i.name === "knowledge_update").execute("c", {}),
  };
}

const realisticBody = ("## Projekte\n" + Array.from({ length: 60 }, (_, i) => `- **2026-11-${String((i % 28) + 1).padStart(2, "0")}**: Eintrag ${i} zur Infrastruktur und Planung mit Details.`).join("\n"));

test("a result that stopped on the token limit is discarded: file, state and queue stay as they were", async (t) => {
  const f = fixture(t, { initialBody: realisticBody });
  f.seed(CARD_A);
  const before = f.read();
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n- **2026-12-11**: ok", stopReason: "length" });
  const res = await f.run();
  assert.match(res.content[0].text, /discarded \(reason=stop-reason-length\)/);
  assert.equal(f.read(), before);
  assert.equal(f.runState(), null);
  assert.equal(f.queue().length, 1);
  assert.ok(f.warnings.some((w) => /knowledge_update verworfen \(reason=stop-reason-length\)/.test(w)));
});

test("N56-E-7 the update is dated by the calendar day of the configured zone", async (t) => {
  const previous = process.env.TZ;
  process.env.TZ = "Etc/GMT+12";
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
  // UTC+14 and UTC-11 can not both share the day of UTC.
  for (const timezone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    const day = () => new Date().toLocaleDateString("sv-SE", { timeZone: timezone });
    const f = fixture(t, { initialBody: realisticBody, timezone });
    f.seed(CARD_A);
    const before = day();
    await f.run();
    const written = /^last_verified: (\S+)$/m.exec(f.read())?.[1];
    assert.ok([before, day()].includes(written), `${timezone}: ${written}`);
  }
});

test("output exactly at the limit without a host stopReason is discarded", async (t) => {
  const f = fixture(t, { initialBody: realisticBody });
  f.seed(CARD_A);
  const before = f.read();
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n" + CARD_A, usage: { outputTokens: p.maxTokens } });
  const res = await f.run();
  assert.match(res.content[0].text, /reason=output-at-limit/);
  assert.equal(f.read(), before);
  assert.equal(f.queue().length, 1);
});

test("an answer ending in a dangling bullet stub (the real file's end) is discarded", async (t) => {
  const f = fixture(t, { initialBody: realisticBody });
  f.seed(CARD_A);
  const before = f.read();
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n" + CARD_A + "\n- **2026-" });
  const res = await f.run();
  assert.match(res.content[0].text, /reason=incomplete-last-line/);
  assert.equal(f.read(), before);
  assert.equal(f.runState(), null);
});

test("the token budget follows the real ratio and the new entries", async (t) => {
  const body = "x".repeat(6_606);
  const f = fixture(t, { initialBody: body });
  f.seed(CARD_A);
  f.state.behavior = (p) => ({ text: body + "\n" + CARD_A, stopReason: "stop" });
  await f.run();
  assert.ok(f.calls[0].maxTokens >= 5_000, `maxTokens ${f.calls[0].maxTokens}`);
});

test("a body too large for one pass is compacted first, then integrated in the same run", async (t) => {
  const big = Array.from({ length: 150 }, (_, i) => `- Zeile ${i} ${"y".repeat(170)}`).join("\n");
  const f = fixture(t, { initialBody: big });
  f.seed(CARD_A);
  const compactedBody = Array.from({ length: 60 }, (_, i) => `- verdichtet ${i} ${"Planung ".repeat(25)}`).join("\n");
  f.state.behavior = (p) => {
    if (isCompaction(p)) return { text: compactedBody, stopReason: "stop" };
    return { text: currentBodyOf(p) + "\n" + CARD_A, stopReason: "stop" };
  };
  const res = await f.run();
  assert.equal(f.calls.length, 2);
  assert.ok(isCompaction(f.calls[0]));
  assert.match(res.content[0].text, /1 memories integrated/);
  assert.match(f.read(), /verdichtet 59/);
  assert.match(f.read(), /Hetzner Falkenstein/);
  assert.equal(f.queue().length, 0);
});

test("a body too large whose compaction fails stays untouched with a visible warning", async (t) => {
  const f = fixture(t, { initialBody: "y".repeat(30_000) });
  f.seed(CARD_A);
  const before = f.read();
  f.state.behavior = () => ({ text: "- Rest", stopReason: "length" });
  const res = await f.run();
  assert.match(res.content[0].text, /compaction failed/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.read(), before);
  assert.equal(f.runState(), null);
  assert.equal(f.queue().length, 1);
  assert.ok(f.warnings.some((w) => /Operator-Eingriff/.test(w)));
});

test("a body between 25k and 44k characters whose compaction still does not fit keeps the queue", async (t) => {
  const f = fixture(t, { initialBody: "y".repeat(30_000) });
  f.seed(CARD_A);
  f.state.behavior = () => ({ text: "y".repeat(26_000), stopReason: "stop" });
  const res = await f.run();
  assert.match(res.content[0].text, /compacted but still too large/);
  assert.equal(f.read().includes("y".repeat(26_000)), true);
  assert.equal(f.queue().length, 1);
});

test("a small ordinary file passes through unchanged apart from the new entries", async (t) => {
  const f = fixture(t, { initialBody: "## Notizen\n- **2026-12-01**: Erste Notiz zur Planung.\n" });
  f.seed(CARD_A);
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n" + CARD_A, stopReason: "stop" });
  const res = await f.run();
  assert.match(res.content[0].text, /1 memories integrated/);
  assert.match(f.read(), /Erste Notiz zur Planung/);
  assert.match(f.read(), /Hetzner Falkenstein/);
  assert.equal(f.calls.length, 1);
});

test("a card whose numbers already stand in the body is not verified without its words", async (t) => {
  const f = fixture(t, { initialBody: "## Termine\n- **2026-12-10**: Termin am 12.12. um 10:30 Uhr\n- Etwas anderes zum Thema\n" });
  f.seed("Neuer Termin 12.12. 10:30 und 2026-12-10 bestätigt Zahnarztpraxis Müller wegen Wurzelbehandlung");
  f.state.behavior = (p) => ({ text: currentBodyOf(p), stopReason: "stop" });
  const res = await f.run();
  assert.match(res.content[0].text, /no memory found in the result/);
  assert.equal(f.queue().length, 1);
});

test("a stored last line with an unbalanced bold marker is kept and does not make the result fail", async (t) => {
  const f = fixture(t, { initialBody: realisticBody + "\n- **2026-12-10**: Notiz endet auf Fett **hier" });
  f.seed(CARD_A);
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n" + CARD_A + "\n- **2026-12-10**: Notiz endet auf Fett **hier", stopReason: "stop" });
  const res = await f.run();
  assert.match(res.content[0].text, /1 memories integrated/);
  assert.match(currentBodyOf(f.calls[0]), /Fett \*\*hier$/);
});

test("cards dropped after three misses are logged by id", async (t) => {
  const f = fixture(t, { initialBody: realisticBody });
  f.seed(CARD_A);
  const idB = f.seed(CARD_B);
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n" + CARD_A, stopReason: "stop" });
  await f.run();
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n- **2026-12-12**: nur ein anderer Eintrag über Gartenarbeit", stopReason: "stop" });
  await f.run();
  await f.run();
  assert.ok(f.warnings.some((w) => w.includes(idB) && /aus der Warteschlange genommen/.test(w)));
});

test("a host without stopReason and usage is flagged as unverifiable in the log", async (t) => {
  const f = fixture(t, { initialBody: realisticBody });
  f.seed(CARD_A);
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n" + CARD_A });
  await f.run();
  assert.ok(f.warnings.some((w) => /weder stopReason noch Ausgabe-Token/.test(w)));
});

test("a complete answer is written; memories are stamped with the run start and leave the queue", async (t) => {
  const f = fixture(t, { initialBody: realisticBody });
  f.seed(CARD_A);
  f.seed(CARD_B);
  const t0 = Date.now();
  let llmStart = Infinity;
  f.state.behavior = async (p) => {
    llmStart = Date.now();
    await new Promise((r) => setTimeout(r, 60));
    return { text: currentBodyOf(p) + "\n" + cardLines(p).join("\n"), stopReason: "stop", usage: { outputTokens: 800 } };
  };
  const res = await f.run();
  assert.match(res.content[0].text, /2 memories integrated/);
  assert.match(f.read(), /Hetzner Falkenstein/);
  assert.equal(f.queue().length, 0);
  const promoted = Object.values(f.runState().promotedKnowledge)[0];
  const stamps = Object.values(promoted.promotedAt);
  assert.equal(stamps.length, 2);
  for (const at of stamps) assert.ok(at >= t0 && at <= llmStart, `stamp ${at - t0} ms after t0, LLM call started at ${llmStart - t0} ms: must be stamped before the LLM call`);
});

test("only memories found in the body are counted; the others stay pending and are dropped after three misses", async (t) => {
  const f = fixture(t, { initialBody: realisticBody });
  const idA = f.seed(CARD_A);
  const idB = f.seed(CARD_B);
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n" + CARD_A, stopReason: "stop" });
  const res = await f.run();
  assert.match(res.content[0].text, /1 memories integrated.*1 not found in body/);
  const promoted = Object.values(f.runState().promotedKnowledge)[0];
  assert.deepEqual(promoted.ids, [idA]);
  assert.deepEqual(f.queue().map((q) => q.memoryId), [idB]);
  assert.equal(f.queue()[0].verifyFailures, 1);
  // Second and third night: the model keeps leaving it out.
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n- **2026-12-12**: " + "nur ein anderer Eintrag über Gartenarbeit", stopReason: "stop" });
  const second = await f.run();
  assert.match(second.content[0].text, /no memory found in the result/);
  assert.equal(f.queue()[0].verifyFailures, 2);
  await f.run();
  assert.equal(f.queue().length, 0);
  assert.deepEqual(Object.values(f.runState().promotedKnowledge)[0].ids, [idA]);
});

test("a dangling tail in the stored body is not sent back to the model", async (t) => {
  const f = fixture(t, { initialBody: realisticBody + "\n- **2026-" });
  f.seed(CARD_A);
  f.state.behavior = (p) => ({ text: currentBodyOf(p) + "\n" + CARD_A, stopReason: "stop" });
  const res = await f.run();
  assert.match(res.content[0].text, /1 memories integrated/);
  assert.ok(!/\*\*2026-\s*$/.test(currentBodyOf(f.calls[0])));
  assert.ok(!/\*\*2026-\s*$/.test(f.read()));
});

test("a truncated pre-compaction blocks integration even when one card fits", async (t) => {
  const body = "y".repeat(22_000);
  const f = fixture(t, { initialBody: body });
  f.seed(CARD_A);
  f.state.behavior = () => ({ text: "- Zeile 0 mit Inhalt", stopReason: "length" });
  await f.run();
  assert.deepEqual(f.calls.map(isCompaction), [true]);
  assert.equal(f.read(), body);
  assert.equal(f.queue().length, 1);
  assert.ok(f.warnings.some((w) => /reason=stop-reason-length/.test(w)));
});

// --- 7.27.1: compaction acceptance and budget-fitted batch -------------------

const liveBody = () => Array.from({ length: 100 }, (_, i) => `- **2026-11-${String((i % 28) + 1).padStart(2, "0")}**: Eintrag ${i} ${"Infrastruktur ".repeat(11)}`).join("\n");
const liveCard = (i) => `Karte ${i} Projekt Alpha${i} Budget ${1000 + i} Euro Ansprechpartner Meier${i}. ${"Detail zur Planung. ".repeat(24)}`.slice(0, 500) + ` Ende${i}.`;


test("live case 12.12.2026: body ~17.7k + 24 cards -> smaller batch without post-compaction", async (t) => {
  const body = liveBody();
  assert.ok(body.length > 16_500 && body.length < 18_500, `body ${body.length}`);
  const f = fixture(t, { initialBody: body, maxPromotions: 30 });
  for (let i = 0; i < 24; i++) f.seed(liveCard(i));
  f.state.behavior = (p) => ({ text: [currentBodyOf(p), ...cardLines(p)].join("\n"), stopReason: "stop" });
  const res = await f.run();
  assert.deepEqual(f.calls.map(isCompaction), [false]);
  const taken = cardLines(f.calls[0]).length;
  assert.ok(taken >= 8 && taken < 24, `taken ${taken}`);
  assert.ok(f.calls[0].maxTokens <= 16_000);
  assert.match(res.content[0].text, new RegExp(`${taken} memories integrated`));
  assert.equal(f.queue().length, 24 - taken, "cards not taken stay pending");
  assert.deepEqual(f.warnings, []);
  assert.equal(Object.values(f.runState().promotedKnowledge)[0].ids.length, taken);
});

test("a compaction returning ~45 % of the body is accepted", async (t) => {
  const body = Array.from({ length: 150 }, (_, i) => `- Zeile ${i} ${"y".repeat(170)}`).join("\n");
  const f = fixture(t, { initialBody: body });
  f.seed(CARD_A);
  const compacted = Array.from({ length: 95 }, (_, i) => `- verdichtet ${i} ${"y".repeat(110)}`).join("\n");
  assert.ok(compacted.length / body.length > 0.4 && compacted.length / body.length < 0.5);
  f.state.behavior = (p) => (isCompaction(p)
    ? { text: compacted, stopReason: "stop" }
    : { text: currentBodyOf(p) + "\n" + CARD_A, stopReason: "stop" });
  const res = await f.run();
  assert.match(res.content[0].text, /1 memories integrated/);
  assert.match(f.read(), /verdichtet 94/);
});

test("a truncated compaction is rejected with the operator warning", async (t) => {
  const f = fixture(t, { initialBody: "y".repeat(30_000) });
  f.seed(CARD_A);
  const before = f.read();
  f.state.behavior = () => ({ text: Array.from({ length: 80 }, (_, i) => `- Zeile ${i} mit Inhalt`).join("\n"), stopReason: "length" });
  await f.run();
  assert.equal(f.read(), before);
  assert.ok(f.warnings.some((w) => /Operator-Eingriff.*|reason=stop-reason-length/.test(w) && /stop-reason-length/.test(w)));
  assert.equal(f.queue().length, 1);
});

test("a collapsed compaction (3 lines) is rejected", async (t) => {
  const f = fixture(t, { initialBody: "y".repeat(30_000) });
  f.seed(CARD_A);
  const before = f.read();
  f.state.behavior = () => ({ text: "# Wissen\n- a\n- b", stopReason: "stop" });
  await f.run();
  assert.equal(f.read(), before);
  assert.ok(f.warnings.some((w) => /reason=collapsed/.test(w) && /Operator-Eingriff/.test(w)));
});

test("integration still rejects a result shorter than 60 % of the body", async (t) => {
  const f = fixture(t, { initialBody: realisticBody });
  f.seed(CARD_A);
  const before = f.read();
  f.state.behavior = (p) => ({ text: currentBodyOf(p).slice(0, 1_500) + "\n" + CARD_A, stopReason: "stop" });
  const res = await f.run();
  assert.match(res.content[0].text, /reason=shorter-than-before/);
  assert.equal(f.read(), before);
});

test("a single card larger than the budget takes the compaction path", async (t) => {
  const body = Array.from({ length: 150 }, (_, i) => `- Zeile ${i} ${"y".repeat(150)}`).join("\n");
  const f = fixture(t, { initialBody: body });
  const huge = "Riesenkarte Projekt Zeta " + "Detail Planung ".repeat(1_100);
  f.seed(huge);
  const compacted = Array.from({ length: 40 }, (_, i) => `- verdichtet ${i} ${"y".repeat(250)}`).join("\n");
  f.state.behavior = (p) => (isCompaction(p)
    ? { text: compacted, stopReason: "stop" }
    : { text: currentBodyOf(p) + "\n" + cardLines(p).join("\n"), stopReason: "stop" });
  await f.run();
  assert.ok(isCompaction(f.calls[0]), "compaction ran before integration");
  assert.ok(f.warnings.some((w) => /Operator-Eingriff/.test(w)) === false);
});

test("zero pending without a note does nothing and calls no LLM", async (t) => {
  const f = fixture(t, { initialBody: liveBody() });
  const res = await f.run();
  assert.match(res.content[0].text, /No pending memories/);
  assert.equal(f.calls.length, 0);
});

test("55,000 characters and 97 pending cards: compact to 60 % before integrating a full batch", async (t) => {
  const f = fixture(t, { initialBody: "y".repeat(55_000), maxPromotions: 24, budget: {} });
  const ids = Array.from({ length: 97 }, (_, i) => f.seed(liveCard(i)));
  f.state.behavior = (p) => ({
    text: isCompaction(p) ? "z".repeat(31_826) : [currentBodyOf(p), ...cardLines(p)].join("\n"),
    stopReason: "stop",
  });
  const res = await f.run();
  assert.deepEqual(f.calls.map(isCompaction), [true, false]);
  assert.match(f.calls[0].messages[1].content, /Target: at most 31826 characters/);
  assert.doesNotMatch(f.calls[0].messages[1].content, /Projekt Alpha/);
  assert.equal(currentBodyOf(f.calls[1]).length, 31_826);
  assert.equal(cardLines(f.calls[1]).length, 24);
  assert.match(res.content[0].text, /24 memories integrated/);
  assert.ok(f.read().includes(liveCard(23)));
  assert.deepEqual(Object.values(f.runState().promotedKnowledge)[0].ids, ids.slice(0, 24));
  assert.deepEqual(f.queue().map(q => q.memoryId).sort(), ids.slice(24).sort());
});

for (const [length, count, compact, taken] of [
  [21_000, 24, true, 18], // Only seven fit before compaction.
  [20_500, 24, false, 8],
  [21_000, 7, false, 7],
]) {
  test(`below 85 %: ${length} characters and ${count} cards, compact=${compact}`, async (t) => {
    const f = fixture(t, { initialBody: "y".repeat(length), maxPromotions: 24 });
    for (let i = 0; i < count; i++) f.seed(liveCard(i));
    f.state.behavior = (p) => ({
      text: isCompaction(p) ? "z".repeat(15_130) : [currentBodyOf(p), ...cardLines(p)].join("\n"),
      stopReason: "stop",
    });
    await f.run();
    assert.deepEqual(f.calls.map(isCompaction), compact ? [true, false] : [false]);
    assert.equal(cardLines(f.calls.at(-1)).length, taken);
    assert.equal(f.queue().length, count - taken);
  });
}

test("an empty file has nothing to compact even if fewer than eight cards fit", async (t) => {
  const f = fixture(t, { budget: { knowledgeMaxTokens: 4_000 }, maxPromotions: 8 });
  for (let i = 0; i < 8; i++) f.seed(liveCard(i).padEnd(600, "x"));
  f.state.behavior = (p) => ({ text: cardLines(p).join("\n"), stopReason: "stop" });
  await f.run();
  assert.deepEqual(f.calls.map(isCompaction), [false]);
  assert.equal(f.queue().length, 2);
});

test("integration above capacity is kept until the next run compacts before integrating", async (t) => {
  const f = fixture(t, { initialBody: "y".repeat(21_000) });
  const first = f.seed(CARD_A);
  const second = f.seed(CARD_B);
  f.state.behavior = () => ({ text: "y".repeat(26_000) + "\n" + CARD_A, stopReason: "stop" });
  await f.run();
  assert.deepEqual(f.calls.map(isCompaction), [false]);
  assert.ok(f.read().endsWith(CARD_A));
  assert.deepEqual(Object.values(f.runState().promotedKnowledge)[0].ids, [first]);
  assert.deepEqual(f.queue().map(q => q.memoryId), [second]);
  f.state.behavior = (p) => ({
    text: isCompaction(p) ? "z".repeat(15_130) + "\n" + CARD_A : currentBodyOf(p) + "\n" + CARD_B,
    stopReason: "stop",
  });
  await f.run();
  assert.deepEqual(f.calls.map(isCompaction), [false, true, false]);
  assert.ok(f.read().endsWith(CARD_A + "\n" + CARD_B));
  assert.equal(f.queue().length, 0);
});

test("pre-pass: a dense body compacted by only ~5 % is accepted when it makes room for a card", async (t) => {
  const body = Array.from({ length: 100 }, (_, i) => `- Zeile ${i} ${"y".repeat(242)}`).join("\n");
  assert.ok(body.length > 25_200 && body.length < 25_600, `body ${body.length}`);
  const f = fixture(t, { initialBody: body });
  f.seed(CARD_A);
  const compacted = Array.from({ length: 100 }, (_, i) => `- Zeile ${i} ${"y".repeat(228)}`).join("\n");
  assert.ok(compacted.length / body.length > 0.92 && compacted.length / body.length < 0.96);
  f.state.behavior = (p) => (isCompaction(p)
    ? { text: compacted, stopReason: "stop" }
    : { text: currentBodyOf(p) + "\n" + CARD_A, stopReason: "stop" });
  const res = await f.run();
  assert.ok(isCompaction(f.calls[0]));
  assert.match(res.content[0].text, /1 memories integrated/);
  assert.equal(f.queue().length, 0);
  assert.ok(!f.warnings.some((w) => /Operator-Eingriff/.test(w)));
});

test("pre-pass: a result that is not shorter at all is still rejected", async (t) => {
  const body = Array.from({ length: 100 }, (_, i) => `- Zeile ${i} ${"y".repeat(242)}`).join("\n");
  const f = fixture(t, { initialBody: body });
  f.seed(CARD_A);
  const before = f.read();
  f.state.behavior = () => ({ text: body, stopReason: "stop" });
  await f.run();
  assert.equal(f.read(), before);
  assert.ok(f.warnings.some((w) => /reason=not-shorter/.test(w)));
});

test("a compaction below 35 % is rejected even with many lines (7.27.0 floor kept)", async (t) => {
  const body = Array.from({ length: 150 }, (_, i) => `- Zeile ${i} ${"y".repeat(170)}`).join("\n");
  const f = fixture(t, { initialBody: body });
  f.seed(CARD_A);
  const before = f.read();
  const tiny = Array.from({ length: 40 }, (_, i) => `- verdichtet ${i} ${"y".repeat(20)}`).join("\n");
  assert.ok(tiny.length / body.length < 0.2);
  f.state.behavior = () => ({ text: tiny, stopReason: "stop" });
  await f.run();
  assert.equal(f.read(), before);
  assert.ok(f.warnings.some((w) => /reason=collapsed/.test(w)));
});

test("the pre-pass prompt targets 60 % of capacity in characters", async (t) => {
  const body = Array.from({ length: 100 }, (_, i) => `- Zeile ${i} ${"y".repeat(242)}`).join("\n");
  const f = fixture(t, { initialBody: body });
  f.seed(CARD_A);
  f.state.behavior = () => ({ text: "", stopReason: "stop" });
  await f.run();
  const prompt = f.calls[0].messages[1].content;
  assert.ok(!prompt.includes(">200 lines"));
  assert.match(prompt, /currently 100 lines, \d+ characters/);
  assert.match(prompt, /Target: at most 15130 characters/);
});

test("250 short lines do not trigger compaction", async (t) => {
  const body = Array.from({ length: 250 }, (_, i) => `- Punkt ${i}`).join("\n");
  const f = fixture(t, { initialBody: body });
  f.seed(CARD_A);
  await f.run();
  assert.deepEqual(f.calls.map(isCompaction), [false]);
  assert.ok(f.read().includes(body));
});

for (const length of [186_999, 187_000, 187_001]) {
  test(`pre-pass triggers at or above 85 % of the agent capacity (${length} characters)`, async (t) => {
    const budget = { knowledgeMaxTokens: 16_000, agents: { curator: { knowledgeMaxTokens: 128_000 } } };
    const f = fixture(t, { initialBody: "y".repeat(length), budget });
    f.seed(CARD_A);
    f.state.behavior = (p) => ({
      text: isCompaction(p) ? "z".repeat(132_000) : currentBodyOf(p) + "\n" + CARD_A, stopReason: "stop",
    });
    await f.run();
    assert.deepEqual(f.calls.map(isCompaction), length >= 187_000 ? [true, false] : [false]);
    if (length >= 187_000) {
      assert.match(f.calls[0].messages[1].content, /Target: at most 132000 characters/);
      assert.ok(!f.read().includes("y".repeat(132_000)));
    }
    assert.equal(f.queue().length, 0);
  });
}

test("pre-pass at 60 % of capacity rescues an oversized body and admits several cards", async (t) => {
  const f = fixture(t, { initialBody: "y".repeat(60_000) });
  f.seed(CARD_A);
  f.seed(CARD_B);
  f.state.behavior = (p) => ({
    text: isCompaction(p) ? "z".repeat(15_130) : [currentBodyOf(p), ...cardLines(p)].join("\n"),
    stopReason: "stop",
  });
  await f.run();
  assert.deepEqual(f.calls.map(isCompaction), [true, false]);
  assert.equal(currentBodyOf(f.calls[1]).length, 15_130);
  assert.equal(cardLines(f.calls[1]).length, 2);
  assert.equal(f.queue().length, 0);
});

// --- 7.27.2: refusal handling -----------------------------------------------

const REFUSAL = "I can't produce this consolidation faithfully in the space available: the source body is very long and a real merge would require reproducing the full text.";
const bigBody = () => Array.from({ length: 150 }, (_, i) => `- Zeile ${i} ${"y".repeat(170)}`).join("\n");
const goodCompacted = () => Array.from({ length: 95 }, (_, i) => `- verdichtet ${i} ${"y".repeat(110)}`).join("\n");

test("the compaction prompt is a plain editing task without 'lose no information'", async (t) => {
  const f = fixture(t, { initialBody: bigBody() });
  f.seed(CARD_A);
  f.state.behavior = (p) => (isCompaction(p) ? { text: goodCompacted(), stopReason: "stop" } : { text: currentBodyOf(p) + "\n" + CARD_A, stopReason: "stop" });
  await f.run();
  const all = f.calls[0].messages.map((m) => m.content).join("\n");
  assert.ok(!/lose no information/i.test(all));
  assert.ok(!/Keep ALL/.test(all));
  assert.equal(f.calls[0].messages[0].role, "system");
  assert.match(f.calls[0].messages[0].content, /not a chat/);
  assert.match(f.calls[0].messages[1].content, /at most \d+ characters/);
});

test("a refused compaction is retried exactly once, then given up without a write", async (t) => {
  const body = bigBody();
  const f = fixture(t, { initialBody: body });
  f.seed(CARD_A);
  f.state.behavior = () => ({ text: REFUSAL, stopReason: "stop" });
  await f.run();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].messages.length, 4);
  assert.equal(f.calls[1].messages[2].role, "assistant");
  assert.equal(f.read(), body);
  assert.ok(f.warnings.some((w) => /reason=refusal/.test(w) && /Operator-Eingriff/.test(w)));
  assert.equal(f.queue().length, 1);
});

test("a refusal followed by a valid answer on the retry is accepted", async (t) => {
  const f = fixture(t, { initialBody: bigBody() });
  f.seed(CARD_A);
  let compactionCalls = 0;
  f.state.behavior = (p) => {
    if (isCompaction(p)) { compactionCalls++; return compactionCalls === 1 ? { text: REFUSAL, stopReason: "stop" } : { text: goodCompacted(), stopReason: "stop" }; }
    return { text: currentBodyOf(p) + "\n" + CARD_A, stopReason: "stop" };
  };
  const res = await f.run();
  assert.equal(compactionCalls, 2);
  assert.match(res.content[0].text, /1 memories integrated/);
  assert.match(f.read(), /verdichtet 94/);
});

test("a refusal is not replayed from the cache on the next run", async (t) => {
  const f = fixture(t, { initialBody: bigBody() });
  f.seed(CARD_A);
  f.state.behavior = () => ({ text: REFUSAL, stopReason: "stop" });
  await f.run();
  await f.run();
  assert.equal(f.calls.length, 4, "the second run reaches the model again");
});

test("a non-refusal rejection (collapsed) is not retried", async (t) => {
  const f = fixture(t, { initialBody: bigBody() });
  f.seed(CARD_A);
  f.state.behavior = () => ({ text: "# Wissen\n- a\n- b", stopReason: "stop" });
  await f.run();
  assert.equal(f.calls.length, 1);
});

test("25k characters and 24 cards fit one integration at the new default", async (t) => {
  const f = fixture(t, { initialBody: "y".repeat(25_000), maxPromotions: 24, budget: {} });
  for (let i = 0; i < 24; i++) f.seed(liveCard(i));
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(cardLines(f.calls[0]).length, 24);
  assert.ok(f.calls[0].maxTokens > 16_000 && f.calls[0].maxTokens <= 32_000);
  assert.equal(f.queue().length, 0);
});

test("each run reads the agent limit again for compaction and integration", async (t) => {
  const settings = { knowledgeMaxTokens: 64000, agents: { curator: { knowledgeMaxTokens: 4000 } } };
  const current = () => ({ plugins: { entries: { "memory-lancedb-namespaced": { config: { schicht15: settings } } } } });
  const f = fixture(t, { initialBody: "y".repeat(55_000), current });
  f.seed(CARD_A);
  f.state.behavior = () => ({ text: "", stopReason: "length" });
  await f.run();
  assert.ok(isCompaction(f.calls[0]));
  assert.equal(f.calls[0].maxTokens, 4000);
  delete settings.agents.curator;
  await f.run();
  assert.ok(!isCompaction(f.calls[1]));
  assert.ok(f.calls[1].maxTokens > 32000);
});

// --- 7.27.3: host refusals, ordered fallback routes and content-free logs -----
const haiku = "anthropic/claude-haiku-5-5";
const opus = "anthropic/claude-opus-4-7";
const fallbackBudget = { model: haiku, knowledgeMaxTokens: 16000, knowledgeFallbackModels: [opus] };

test("pre-compaction: retry Haiku once, use Opus with the same budget, then integrate with Haiku", async (t) => {
  const f = fixture(t, { initialBody: bigBody(), budget: fallbackBudget });
  f.seed(CARD_A);
  f.state.behavior = (p) => {
    if (!isCompaction(p)) return { text: currentBodyOf(p) + "\n- " + CARD_A, stopReason: "stop" };
    if (p.model === opus) return { text: goodCompacted(), stopReason: "stop" };
    return { text: "", stop_reason: "refusal", stop_details: { category: "reasoning_extraction", message: CARD_B } };
  };
  await f.run();
  assert.deepEqual(f.calls.map(p => p.model), [haiku, haiku, opus, haiku]);
  assert.deepEqual(f.calls.slice(0, 3).map(p => p.maxTokens), [16000, 16000, 16000]);
  assert.deepEqual(f.calls[2].messages, f.calls[0].messages);
  assert.ok(f.calls[1].messages.every(m => m.content));
  assert.match(f.read(), /verdichtet 94/);
  assert.ok(f.read().includes(CARD_A));
  assert.equal(f.queue().length, 0);
  const logs = f.warnings.join("\n");
  assert.match(logs, /model=anthropic\/claude-haiku-5-5.*stopReason=refusal.*category=reasoning_extraction/);
  assert.ok(logs.includes(`knowledge_update — Ausweichmodell ${opus} nach Ablehnung (refusal/reasoning_extraction)`));
  assert.doesNotMatch(logs, /Hetzner|Schneider|Zeile 0|Rewrite this/);
});

test("refusals through the last fallback leave even a partially fitting batch untouched and uncached", async (t) => {
  const body = "y".repeat(21_000);
  const f = fixture(t, { initialBody: body, budget: fallbackBudget, maxPromotions: 8 });
  for (let i = 0; i < 8; i++) f.seed(liveCard(i));
  f.state.behavior = () => ({ text: goodCompacted(), stopReason: "refusal", stopDetails: { category: "unsafe\n" + CARD_B } });
  await f.run();
  await f.run();
  assert.deepEqual(f.calls.map(p => p.model), [haiku, haiku, opus, haiku, haiku, opus]);
  assert.ok(f.calls.every(isCompaction));
  assert.equal(f.read(), body);
  assert.equal(f.queue().length, 8);
  assert.equal(f.runState(), null);
  assert.ok(f.warnings.some(w => w.includes("Operator-Eingriff")));
  assert.ok(f.warnings.some(w => w.includes(opus) && w.includes("stopReason=refusal")));
  assert.doesNotMatch(f.warnings.join("\n"), /unsafe|Schneider|verdichtet 94/);
});

test("integration uses the live agent list, skips unknown models and never retries a fallback", async (t) => {
  const settings = { knowledgeFallbackModels: ["global/other"], agents: { curator: {
    knowledgeFallbackModels: [haiku, "provider/unknown", "provider/denies", "provider/denies", opus],
  } } };
  const current = () => ({ plugins: { entries: { "memory-lancedb-namespaced": { config: { schicht15: settings } } } } });
  const f = fixture(t, { initialBody: realisticBody, budget: fallbackBudget, current });
  f.seed(CARD_A);
  f.state.behavior = (p) => {
    if (p.model === haiku) return { text: REFUSAL };
    if (p.model === "provider/unknown") throw new Error("Plugin LLM completion failed: Unknown model: provider/unknown " + CARD_B);
    if (p.model === "provider/denies") throw Object.assign(new Error(CARD_B), {
      stopReason: "refusal", stopDetails: { category: "reasoning_extraction" },
    });
    return { text: currentBodyOf(p) + "\n- " + CARD_A, stopReason: "stop" };
  };
  await f.run();
  assert.deepEqual(f.calls.map(p => p.model), [haiku, "provider/unknown", "provider/denies", opus]);
  assert.ok(f.calls.every(p => p.maxTokens === f.calls[0].maxTokens));
  assert.ok(f.read().includes(CARD_A));
  assert.equal(f.queue().length, 0);
  const logs = f.warnings.join("\n");
  assert.match(logs, /Integration.*stopReason=unknown/);
  assert.match(logs, /unbekanntes Modell provider\/unknown/);
  assert.match(logs, /provider\/denies.*category=reasoning_extraction/);
  assert.doesNotMatch(logs, /Schneider|Hetzner|produce this consolidation/);
});

test("pre-compaction above 85 %: host refusal error gets one clarification, then Opus", async (t) => {
  const body = bigBody().split("\n").slice(0, 120).join("\n");
  const f = fixture(t, { initialBody: body, budget: fallbackBudget });
  f.seed(CARD_A);
  f.state.behavior = (p) => {
    if (!isCompaction(p)) return { text: currentBodyOf(p) + "\n- " + CARD_A, stopReason: "stop" };
    if (p.model === haiku) throw new Error("Isolated completion failed with stop reason refusal.");
    return { text: goodCompacted(), stopReason: "stop" };
  };
  await f.run();
  assert.deepEqual(f.calls.map(p => p.model), [haiku, haiku, opus, haiku]);
  assert.match(f.read(), /verdichtet 94/);
  assert.ok(f.read().includes(CARD_A));
  assert.equal(f.queue().length, 0);
});

for (const [label, behavior] of [
  ["timeout", () => { throw Object.assign(new Error("timeout"), { name: "TimeoutError" }); }],
  ["collapsed", () => ({ text: "# Wissen\n- a\n- b", stopReason: "stop" })],
  ["truncated", () => ({ text: REFUSAL, stop_reason: "max_tokens" })],
  ["empty", () => ({ text: "" })],
  ["unknown primary", () => { throw new Error("Plugin LLM completion failed: Unknown model: " + haiku); }],
  ["policy denial", () => { throw Object.assign(new Error("denied"), { code: "LLM_COMPLETION_NOT_AUTHORIZED" }); }],
]) test(`no model change for ${label}`, async (t) => {
  const f = fixture(t, { initialBody: bigBody(), budget: fallbackBudget });
  f.seed(CARD_A);
  f.state.behavior = behavior;
  await f.run();
  assert.deepEqual(f.calls.map(p => p.model), [haiku]);
  assert.equal(f.read(), bigBody());
  assert.equal(f.queue().length, 1);
});

test("an empty agent list disables the global list and preserves single-attempt integration", async (t) => {
  const budget = { ...fallbackBudget, agents: { curator: { knowledgeFallbackModels: [] } } };
  const f = fixture(t, { initialBody: realisticBody, budget });
  f.seed(CARD_A);
  f.state.behavior = () => ({ text: realisticBody + "\n- " + CARD_A, stopReason: "refusal" });
  await f.run();
  assert.deepEqual(f.calls.map(p => p.model), [haiku]);
  assert.equal(f.read(), realisticBody);
  assert.equal(f.queue().length, 1);
  assert.match(f.warnings.join("\n"), /Integration.*stopReason=refusal/);
});

test("an agent route cannot overwrite a fallback, and a truncated fallback ends the chain", async (t) => {
  const budget = { model: "provider/base", knowledgeFallbackModels: [haiku, opus, "provider/last"] };
  const llmRouter = { agentModels: { curator: { schicht15: haiku } } };
  const f = fixture(t, { initialBody: realisticBody, budget, llmRouter });
  f.seed(CARD_A);
  f.state.behavior = (p) => p.model === haiku
    ? { text: "", stopReason: "refusal" }
    : { text: REFUSAL, stopReason: "length" };
  await f.run();
  assert.deepEqual(f.calls.map(p => p.model), [haiku, opus]);
  assert.equal(f.read(), realisticBody);
  assert.equal(f.queue().length, 1);
});

test("unknown final fallback aborts without writing or exposing provider errors", async (t) => {
  const f = fixture(t, { initialBody: realisticBody, budget: fallbackBudget });
  f.seed(CARD_A);
  f.state.behavior = (p) => {
    if (p.model === haiku) return { text: REFUSAL, stopReason: "stop" };
    throw new Error("Plugin LLM completion failed: Unknown model: " + opus + " " + CARD_B);
  };
  await f.run();
  assert.deepEqual(f.calls.map(p => p.model), [haiku, opus]);
  assert.equal(f.read(), realisticBody);
  assert.equal(f.runState(), null);
  assert.equal(f.queue().length, 1);
  assert.ok(f.warnings.some(w => w.includes("unbekanntes Modell " + opus)));
  assert.doesNotMatch(f.warnings.join("\n"), /Schneider|Hetzner|produce this consolidation/);
});

for (const code of ["LLM_COMPLETION_NOT_AUTHORIZED", "LLM_COMPLETION_ABORTED", "LLM_COMPLETION_TIMEOUT"]) {
  test(`structured ${code} ends the chain even when the error says unknown model`, async (t) => {
    const budget = { ...fallbackBudget, knowledgeFallbackModels: [opus, "provider/unreached"] };
    const f = fixture(t, { initialBody: realisticBody, budget });
    f.seed(CARD_A);
    f.state.behavior = (p) => {
      if (p.model === haiku) return { text: "", stopReason: "refusal" };
      throw Object.assign(new Error("Unknown model: " + opus), { code });
    };
    await f.run();
    assert.deepEqual(f.calls.map(p => p.model), [haiku, opus]);
    assert.equal(f.read(), realisticBody);
    assert.equal(f.queue().length, 1);
  });
}

test("an implicit primary reported by the host is skipped in the fallback list", async (t) => {
  const budget = { knowledgeFallbackModels: ["vendor/primary", opus] };
  const f = fixture(t, { initialBody: realisticBody, budget });
  f.seed(CARD_A);
  f.state.behavior = p => p.model === opus
    ? { text: realisticBody + "\n- " + CARD_A, stopReason: "stop" }
    : { text: "", model: "primary", provider: "vendor", stopReason: "refusal" };
  await f.run();
  assert.deepEqual(f.calls.map(p => p.model), [undefined, opus]);
  assert.equal(f.queue().length, 0);
});

test("an unstopped near-limit update is neither accepted nor replayed on the next run", async (t) => {
  const f = fixture(t, { initialBody: realisticBody });
  f.seed(CARD_A);
  const text = realisticBody + "\n- " + CARD_A;
  f.state.behavior = p => ({ text, usage: { outputTokens: p.maxTokens - 1 } });
  const first = await f.run();
  assert.match(first.content[0].text, /reason=output-at-limit/);
  assert.equal(f.read(), realisticBody);
  f.state.behavior = () => ({ text, stopReason: "stop" });
  await f.run();
  assert.equal(f.calls.length, 2);
  assert.equal(f.queue().length, 0);
});

test("a missing card gets a fresh provider attempt on each identical integration", async (t) => {
  const f = fixture(t, { initialBody: realisticBody });
  f.seed(CARD_A);
  f.state.behavior = () => ({ text: realisticBody, stopReason: "stop" });
  await f.run();
  await f.run();
  assert.equal(f.queue()[0].verifyFailures, 2);
  f.state.behavior = () => ({ text: realisticBody + "\n- " + CARD_A, stopReason: "stop" });
  await f.run();
  assert.equal(f.calls.length, 3);
  assert.match(f.read(), /Hetzner Falkenstein/);
  assert.equal(f.queue().length, 0);
});

for (const header of ["---\nsource_memories: [a]\n--- x\n", "---\nsource_memories: [a\n---\n", "---\nsource_memories:\n  - a\nsource_memories:\n  - b\n---\n"]) {
  test("A6 an unreadable source list stops the update before the model, " + JSON.stringify(header), async (t) => {
    const f = fixture(t, { initialBody: header + realisticBody });
    f.seed(CARD_A);
    const before = f.read();
    assert.match((await f.run()).content[0].text, /not readable/);
    assert.equal(f.read(), before);
    assert.equal(f.calls.length, 0);
    assert.equal(f.queue().length, 1);
  });
}
