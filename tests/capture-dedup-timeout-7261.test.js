// 7.26.1: the capture duplicate check runs with bounded parallelism and a failed
// check never drops a memory (a missed duplicate is repairable, a lost one is not).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createTurnCapture, DEDUP_CHECK_CONCURRENCY, mapWithConcurrency } from "../engine/capture/capture-turn.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { generateSummary } from "../lib/text-utils.js";

const WORDS = ["Anbieter", "Vertrag", "Termin", "Rechnung", "Projekt", "Umzug", "Urlaub", "Garten", "Steuer", "Konzert"];
const sentence = (i, j) => `Notiz ${i}.${j}: ${WORDS[(i + j) % WORDS.length]} Nummer ${i * 10 + j} muss am ${j + 1}. des Monats mit ${WORDS[(i * 3 + j) % WORDS.length]} geklärt werden.`;
// Several independent statements per message so that chunking expands one turn into many items.
const message = (i) => ({ role: "user", content: Array.from({ length: 8 }, (_, j) => sentence(i, j)).join("\n\n") });

async function run(searchImpl, input = 5, sessionKey = "agent:main:telegram:direct:42", saved, runId = "r1") {
  const rows = [];
  const lines = [];
  const messages = Array.isArray(input) ? input : Array.from({ length: input }, (_, i) => message(i));
  const db = {
    search: searchImpl,
    findCaptureRowsBySourceMessageId: async () => [],
    store: async (row) => { rows.push(row); saved?.push(row); },
    update: async () => {},
  };
  const handler = createTurnCapture({
    cfg: {},
    host: {
      logger: { info: (m) => lines.push(m), debug() {}, warn: (m) => lines.push(m) },
      config: () => ({ agents: { list: [{ id: "main", name: "Pilot" }] } }),
    },
    pool: { withDb: async (_a, work) => work(db) },
    runtimeScheduler: { enqueueCapture: async (_a, _o, work) => work() },
    workspacePolicyGuard: { automatic: () => ({ allowed: true }) },
    embeddingCleanTextCfg: { enabled: true, stripSpeaker: false },
    embeddings: { embed: async () => [0, 1] },
    epistemicCutoffBoot: { ok: true },
    classifyEmotionForStore: async () => ({ emotion: {}, emotionStatus: "final" }),
    emotionalPool: { snapshot: () => ({}) },
    generateSummary,
    summaryMaxWords: 2,
    runSpeakerProposalPipeline: async () => {},
    getNeoStore: () => ({ readHooks: () => ({ agent_end: { lastProcessedMessageCount: messages.length } }) }),
    textSuggestsGroupOrigin: () => false,
    waitForTimeoutSettlement: async () => ({ status: "fulfilled" }),
  });
  const report = {};
  await handler(
    { success: true, runId, messages },
    { agentId: "main", sessionKey, senderId: "current", senderName: "Current sender" },
    { incognitoClassified: true, agentContext: { origin: "user" }, memoryCtx: { agentId: "main" }, report },
  );
  return { rows, lines, report };
}

describe("capture dedup check (7.26.1)", () => {
  it("mapWithConcurrency keeps order and never exceeds the limit", async () => {
    let active = 0;
    let peak = 0;
    const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8, 9], 3, async (n) => {
      active++; peak = Math.max(peak, active);
      await new Promise((r) => setImmediate(r));
      active--;
      return n * 2;
    });
    assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14, 16, 18]);
    assert.equal(peak, 3);
  });

  it("stores every item when the duplicate lookup times out, counts them, and runs at most 4 checks at once", async () => {
    let active = 0;
    let peak = 0;
    const { rows, lines, report } = await run(async () => {
      active++; peak = Math.max(peak, active);
      await new Promise((r) => setImmediate(r));
      active--;
      throw new TimeoutError("MemoryDB.vectorSearchActive", 10000);
    });
    assert.equal(DEDUP_CHECK_CONCURRENCY, 4);
    assert.ok(rows.length >= 20, `stored ${rows.length}`);
    assert.ok(peak >= 2 && peak <= 4, `peak ${peak}`);
    assert.ok(lines.some((l) => l.includes(`dedupUnchecked=${rows.length}`)), lines.join("\n"));
    assert.equal(report.incomplete, undefined);
  });

  it("stops checking after the first timeout (no 11 rounds of timeouts) and reports the unchecked count", async () => {
    let calls = 0;
    const { rows, report } = await run(async () => {
      calls++;
      await new Promise((r) => setImmediate(r));
      throw new TimeoutError("MemoryDB.vectorSearchActive", 10000);
    });
    assert.ok(rows.length >= 20, `stored ${rows.length}`);
    assert.ok(calls <= DEDUP_CHECK_CONCURRENCY, `checks after breaker: ${calls}`);
    assert.equal(report.dedupUnchecked, rows.length);
  });

  it("keeps checking after non-timeout errors", async () => {
    let calls = 0;
    const { rows } = await run(async () => { calls++; throw new Error("boom"); }, 3);
    assert.equal(calls, rows.length);
  });

  it("still drops real duplicates when the lookup works", async () => {
    const first = await run(async () => []);
    const { rows } = await run(async () => first.rows.map(entry => ({ entry, score: 0.99 })));
    assert.equal(rows.length, 0);
  });
});

it("V2-10: main without a peer keeps the same statement of another chat, but not a replay", async () => {
  const rows = [];
  const search = async () => rows.map(entry => ({ entry }));
  const turn = (runId, ...messages) => run(search, messages, "agent:main:main", rows, runId);
  const at = Date.now() - 3_600_000;
  const first = { ...message(0), timestamp: at };
  const other = { ...message(0), timestamp: at + 600_000 };
  await turn("r1", first);
  const stored = rows.length;
  assert.ok(stored > 0);
  await turn("r2", first);
  assert.equal(rows.length, stored, "the message from the history");
  for (const row of rows) row.createdAt = at + 1_000;
  await turn("r3", first, other);
  assert.equal(rows.length, stored * 2, "the same text sent in the other chat");
  await turn("r4", first, other);
  assert.equal(rows.length, stored * 2);
});

it("V2-11: overlapping turns reserve peer-bound replay texts before lookup", async () => {
  const rows = [];
  const search = async () => {
    const hits = rows.map(entry => ({ entry }));
    await new Promise(resolve => setImmediate(resolve));
    return hits;
  };
  const [a, b] = await Promise.all(["a", "b"].map(id => run(search, 1, undefined, rows, id)));
  assert.ok(a.rows.length > 0);
  assert.equal(b.rows.length, 0);
});
