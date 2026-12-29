// Review round 61, N61-E: marks on joined turn parts, the lens lookup at its timeout, and hints
// that count as shown only when they are part of the final text.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryDB } from "../engine/store/memory-db.js";
import { formatToolMemoryHeader } from "../engine/tools/memory-tool-output.js";
import { loadGovernorState } from "../lib/proactive-governor.js";
import { formatRelevantMemoriesContext } from "../lib/relevant-memory-context.js";
import { attachTraceToMemory, textPreview } from "../lib/recall-decision-trace.js";
import { frameRecallConfidence } from "../lib/recall-confidence-framing.js";
import { applySemanticLensToRecall } from "../lib/semantic-lens-index.js";
import { pendingNoticePath } from "../lib/setup/feature-profiles.js";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { SCENARIOS } from "./fixtures/golden-prefix/scenarios.js";
import { FROZEN_NOW, runScenario } from "./helpers/golden-prefix-driver.js";

const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const basic = SCENARIOS.find((s) => s.name === "recall-basic");
const agentId = basic.agentId;
const DM = `agent:${agentId}:telegram:default:direct:42`;
const question = "Auf welchem Port hört der Testserver Aurora?";
const recallConfig = {
  canonicalFirst: false, maxPromptMemories: 5, decisionTrace: { enabled: false }, semanticCompression: { enabled: false },
  chronologicalGrouping: false, relativeFreshness: false,
};

/**
 * Recall over stored messages. `rows`: [text, turn, day, topic], where rows of one turn are joined.
 * `links`: [older row, newer row, relation]. Returns the rendered records.
 */
async function recordsOf(rows, links, recall = {}) {
  const block = await runScenario({
    ...basic, name: "marks-n61",
    config: { recall: { ...recallConfig, supersession: { mode: "on", timeoutMs: 2000 }, ...recall } },
    topics: { [question]: "port", ...Object.fromEntries(rows.map(([text, , , topic = "port"]) => [text, topic])) },
    memories: rows.map(([text, turn, day], n) => ({
      id: id(n), text, category: "fact",
      fields: {
        status: "active", origin: "dm", sourceMessageRole: "user", sessionKey: DM, sourceTurnId: turn,
        sourceMessageId: `msg-${turn.repeat(64)}`, createdAt: Date.UTC(2026, 0, day) + n,
      },
    })),
    event: { ...basic.event, prompt: question, messages: [{ role: "user", content: question }], sessionKey: DM },
    ctx: { ...basic.ctx, sessionKey: DM },
  }, {
    async prepare({ baseDbPath, db }) {
      const sidecar = openSupersessionStore(baseDbPath, agentId, { write: true });
      try {
        for (const [older, newer, relation] of links) {
          sidecar.record("", await db.getById(id(older)), await db.getById(id(newer)), { relation, confidence: 0.95 }, "test-model", Date.now(), "scan");
        }
      } finally { sidecar.close(); }
    },
  });
  return [...block.matchAll(/<memory-record([^>]*)>([\s\S]*?)<\/memory-record>/gu)].map(([, attributes, body]) => ({
    body, trace: / (source-stage="[^"]*" score="[^"]*")/u.exec(attributes)?.[1], supersession: / supersession="([^"]*)"/u.exec(attributes)?.[1], conflict: / conflict="([^"]*)"/u.exec(attributes)?.[1],
  }));
}
const withText = (records, text) => records.find(({ body }) => body.includes(text));

const OLD = "Der Testserver Aurora hört auf Port 3000.";
const VAULT = "Das Passwort für Aurora liegt im Tresor.";
const BACKUP = "Aurora sichert jede Nacht um zwei Uhr.";
const NEW = "Der Testserver Aurora hört jetzt auf Port 8080.";
const NEW_BACKUP = "Aurora sichert jetzt um vier Uhr.";

test("a joined turn is outdated as a whole only when every part is replaced", async () => {
  const single = withText(await recordsOf([[OLD, "a", 10], [NEW, "b", 12]], [[0, 1, "ERSETZT"]]), OLD);
  assert.equal(single.supersession, "überholt durch Stand vom 12.01.2026");

  const rows = [[OLD, "a", 10], [BACKUP, "a", 10], [VAULT, "a", 10], [NEW, "b", 12], [NEW_BACKUP, "c", 14]];
  const one = withText(await recordsOf(rows, [[0, 3, "ERSETZT"]]), OLD);
  assert.ok(one.body.includes(VAULT));
  assert.equal(one.supersession, `teilweise überholt: „${OLD}“ durch Stand vom 12.01.2026`);

  const two = withText(await recordsOf(rows, [[0, 3, "ERSETZT"], [1, 4, "ERSETZT"]]), OLD);
  assert.equal(two.supersession, `teilweise überholt: „${OLD}“ durch Stand vom 12.01.2026; „${BACKUP}“ durch Stand vom 14.01.2026`);

  const each = withText(await recordsOf(rows.toSpliced(2, 1), [[0, 2, "ERSETZT"], [1, 3, "ERSETZT"]]), OLD);
  assert.equal(each.supersession, `überholt: „${OLD}“ durch Stand vom 12.01.2026; „${BACKUP}“ durch Stand vom 14.01.2026`);

  const all = withText(await recordsOf(rows.toSpliced(2, 1), [[0, 2, "ERSETZT"], [1, 2, "ERSETZT"]]), OLD);
  assert.equal(all.supersession, "überholt durch Stand vom 12.01.2026");
});

test("a conflict of one part does not mark the whole joined turn", async () => {
  const records = await recordsOf([[OLD, "a", 10], [VAULT, "a", 10], [NEW, "b", 12]], [[0, 2, "WIDERSPRICHT"]]);
  assert.equal(withText(records, OLD).conflict, `teilweise im Widerspruch: „${OLD}“ zu Stand vom 12.01.2026`);
  assert.equal(withText(records, NEW).conflict, "widerspricht Stand vom 10.01.2026");
});

test("a joined turn with a valid part keeps its text when the block runs out of room", async () => {
  const filler = (n) => `Aurora-Notiz ${n}: ${"Der Wartungsplan nennt noch weitere Schritte. ".repeat(12)}`;
  const long = `${OLD} ${"Der Port steht auch im Handbuch der Anlage. ".repeat(6)}`.trim();
  const rows = [[long, "a", 10], [VAULT, "a", 10], [filler(1), "d", 13], [filler(2), "e", 13], [filler(3), "f", 13], [NEW, "b", 12, "far"]];
  // The newer statement is not among the hits, so it has to be added to a full block.
  const recall = { maxPromptMemories: 4, fullTextTopRecords: 4, globalInjectMaxChars: 2900 };
  const joined = withText(await recordsOf(rows, [[0, 5, "ERSETZT"]], recall), OLD);
  assert.ok(joined.supersession, "the newer statement was added");
  assert.ok(joined.body.includes(VAULT), "the valid part is still readable");
});

test("a marked record keeps the source and score of its own trace", async () => {
  const recall = { decisionTrace: { enabled: true, includeInPrompt: true } };
  const rows = [[OLD, "a", 10], [NEW, "b", 12], [VAULT, "c", 9]];
  const before = withText(await recordsOf(rows, [], recall), OLD);
  const marked = withText(await recordsOf(rows, [[0, 1, "ERSETZT"]], recall), OLD);
  assert.ok(marked.supersession);
  assert.match(before.trace, /^source-stage="vector" /);
  assert.equal(marked.trace, before.trace);

  const hits = [0.9, 0.5, 0.1].map((relevanceScore, n) => attachTraceToMemory(
    { id: id(n), category: "fact", source: "memory", display: `Notiz ${n}`, relevanceScore }, { sourceStage: "vector", score: relevanceScore },
  ));
  const { items, hedgedIds } = frameRecallConfidence(hits);
  assert.deepEqual(hedgedIds, [id(2)]);
  const block = formatRelevantMemoriesContext(items, { decisionTrace: { candidates: [], decisions: [] }, traceOptions: { includeInPrompt: true } });
  assert.match(block, /source-stage="vector" score="0\.100"/);
  assert.ok(!JSON.stringify(items).includes("sourceStage"));
});

test("a trace preview never ends in half a character", () => {
  assert.equal(textPreview("😀".repeat(100), 41), `${"😀".repeat(20)}…`);
});

test("the store names the reason when it falls back from a filtered search", async () => {
  const lines = [];
  const vectorId = id(1);
  const db = new MemoryDB("/unused", 2, { debug: (line) => lines.push(line) });
  const query = (filtered) => ({
    distanceType() { return this; }, refineFactor() { return this; }, limit() { return this; }, where: () => query(true),
    toArray: async () => { if (filtered) throw new Error("no such column"); return [{ id: vectorId, status: "active" }, { id: id(2), status: "deleted", _distance: 0 }]; },
  });
  db.table = { vectorSearch: () => query(false) };
  db._assertTrustedPath = () => {};
  db.init = async () => {};
  db._hasAnyRows = async () => true;
  assert.deepEqual((await db.vectorSearchActive([0, 1], 5)).map((row) => row.id), [vectorId]);
  assert.deepEqual((await db.searchDeleted([0, 1], 5)).map((row) => row.id), [id(2)]);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /filtered vector search failed/);
  assert.match(lines[1], /filtered search of deleted rows failed/);

  lines.length = 0;
  db.schemaFieldNames = new Set(["id", "memoryKind"]);
  db.lancedbProvider = async () => ({ Index: { btree: () => ({}), bitmap: () => ({}) } });
  db.table = { listIndices: async () => [], createIndex: async () => { throw new Error("unsupported"); } };
  await db.ensureScalarIndexes();
  assert.deepEqual(lines.map((line) => /scalar index (\w+) not created/.exec(line)?.[1]), ["id", "memoryKind"]);
});

test("the quoted part cannot leave its mark, and a hidden target leaves none", () => {
  const text = `Port "3000" „alt“ <b> & so\nweiter ${"x".repeat(200)}`;
  const item = {
    id: "a", category: "fact", source: "memory", display: "Text", createdAt: Date.UTC(2026, 0, 10),
    replacedParts: [{ id: "b", createdAt: Date.UTC(2026, 0, 12), text }],
    conflictingParts: [{ id: "gone", createdAt: Date.UTC(2026, 0, 12), text }],
  };
  const quoted = `Port '3000' 'alt' &lt;b&gt; &amp; so weiter ${"x".repeat(46)}…`;
  const block = formatRelevantMemoriesContext([item, { id: "b", category: "fact", source: "memory", display: "Neu", createdAt: Date.UTC(2026, 0, 12) }]);
  assert.ok(block.includes(` supersession="teilweise überholt: „${quoted}“ durch Stand vom 12.01.2026"`), block);
  assert.ok(!block.includes(" conflict="));
  const header = formatToolMemoryHeader({ id: "a", category: "fact" }, { formatValidity: () => "", link: { row: item, isVisible: (target) => target === "b" } });
  assert.ok(header.endsWith(`, ID: a, teilweise überholt: „${quoted}“ durch Stand vom 12.01.2026)`), header);
});

const lensIndex = {
  version: 1, memoryToCommunity: { base: "c" },
  communities: { c: { bridgeMemoryIds: ["b1", "b2"], representativeMemoryIds: ["r1", "secret"], fadedCandidateMemoryIds: ["f1"] } },
};
const lensBase = [{ entry: { id: "base", status: "active", text: "harbour crane maintenance schedule" }, score: 0.9 }];
const lensRow = (rowId) => ({ id: rowId, status: "active", text: `harbour crane maintenance note ${rowId}` });

test("the lens keeps the rows it checked before the timeout, and later rows change nothing", async () => {
  const lines = [];
  const admitted = [];
  let release;
  const late = new Promise((resolve) => { release = resolve; });
  const result = await applySemanticLensToRecall(lensBase, {
    semanticLens: { timeoutMs: 50 }, index: lensIndex, logger: { debug: (line) => lines.push(line) },
    getMemoryById: async (rowId) => { if (rowId !== "b1") await late; return lensRow(rowId); },
    admitMemory: ({ id: rowId }) => { admitted.push(rowId); return true; },
  });
  assert.equal(result.timedOut, true);
  assert.deepEqual(result.lensMemories.map(({ entry }) => entry.id), ["b1"]);
  assert.deepEqual(result.memories.map(({ entry }) => entry.id), ["base", "b1"]);
  assert.deepEqual(lines, ["semantic-lens: timeout after 50 ms, checked=1 kept=1"]);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(result.lensMemories.map(({ entry }) => entry.id), ["b1"]);
  assert.deepEqual(admitted, ["b1"]);
});

test("the lens asks for admission only for rows that can still take a slot", async () => {
  const asked = [];
  const admitted = [];
  const { lensMemories } = await applySemanticLensToRecall(lensBase, {
    semanticLens: { timeoutMs: 5000, maxLensMemories: 3 }, index: lensIndex,
    getMemoriesByIds: async (ids) => { asked.push(ids); return new Map(ids.filter((rowId) => rowId !== "b2").map((rowId) => [rowId, lensRow(rowId)])); },
    admitMemory: ({ id: rowId }) => { admitted.push(rowId); return rowId !== "secret"; },
  });
  assert.deepEqual(asked, [["b1", "b2", "r1", "secret", "f1"]]);
  assert.deepEqual(admitted, ["b1", "r1", "secret", "f1"]);
  assert.deepEqual(lensMemories.map(({ entry }) => entry.id), ["b1", "r1", "f1"]);
});

/** A turn with every one-time hint pending. Returns the prompt text and what was recorded as shown. */
async function hintTurn(globalInjectMaxChars) {
  const recorded = {};
  let paths;
  const day = new Date(FROZEN_NOW).toISOString().slice(0, 10);
  const text = await runScenario({
    ...basic, name: "hints-n61", startNotice: "Neue Funktionen sind verfügbar.",
    config: { recall: { ...recallConfig, globalInjectMaxChars } },
  }, {
    prepare({ workspaceDir }) {
      const learning = join(workspaceDir, ".adaptive-learning");
      mkdirSync(learning, { recursive: true });
      writeFileSync(join(learning, "reply-outcomes.jsonl"), JSON.stringify({
        agentId, sessionKey: basic.ctx.sessionKey, outcome: "asked_details", topic: "Backup einrichten", timestamp: FROZEN_NOW - 86_400_000,
      }) + "\n");
      writeFileSync(join(learning, "skill-proposals.jsonl"), JSON.stringify({
        id: "p1", agentId, skillName: "aurora-pruefen", description: "Aurora prüfen", status: "pending_review", createdAt: new Date(FROZEN_NOW).toISOString(),
      }) + "\n");
      writeFileSync(join(workspaceDir, ".dream-echoes.jsonl"), JSON.stringify({
        sentence: "Mir ist der Hafen durch den Kopf gegangen.", createdAt: FROZEN_NOW - 3_600_000, aclBindings: { scope: "agent-private", agentId },
      }) + "\n");
      paths = { workspaceDir, learning, notice: pendingNoticePath(process.env.OPENCLAW_HOME) };
    },
    hostEvents: {
      emit(name) {
        if (name !== "recall.completed") return;
        const json = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8").trim().split("\n").at(-1)) : null);
        recorded.threads = json(join(paths.workspaceDir, ".open-threads-shown.json"))?.date === day;
        recorded.echo = json(join(paths.workspaceDir, ".dream-echo-shown.json"))?.date === day;
        recorded.echoBudget = loadGovernorState(paths.workspaceDir).sends.length;
        recorded.skill = Boolean(json(join(paths.learning, "skill-proposals-presented.jsonl"))?.proposalIds.includes("p1"));
        recorded.notice = !existsSync(paths.notice);
      },
    },
  });
  return {
    length: text.length, recorded,
    shown: {
      threads: text.includes("Backup einrichten"), echo: text.includes("der Hafen"), echoBudget: Number(text.includes("der Hafen")),
      skill: text.includes("<skill-proposal-reminder>"), notice: text.includes("Neue Funktionen sind verfügbar."),
    },
  };
}

test("a hint is recorded as shown only when the final text contains it", async () => {
  const all = { threads: true, echo: true, echoBudget: 1, skill: true, notice: true };
  const { length, ...full } = await hintTurn(17_000);
  assert.deepEqual(full, { recorded: all, shown: all });
  // The cut falls after the last record, so only the hint behind it is lost.
  const clipped = await hintTurn(length - 1);
  assert.deepEqual(clipped.shown, { ...all, skill: false });
  assert.deepEqual(clipped.recorded, clipped.shown);
  const none = await hintTurn(1);
  assert.deepEqual(none.shown, { threads: false, echo: false, echoBudget: 0, skill: false, notice: false });
  assert.deepEqual(none.recorded, none.shown);
});
