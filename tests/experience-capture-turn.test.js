// 7.26.0: agent_end (createTurnCapture) unter einer Erlebnis-Stufe. Aware und
// accurate duerfen keinen LLM-Aufruf ausloesen (kein Zusammenfassen, keine
// Light-Dream-/Persona-/Episoden-LLM), aware fragt das Decision-Modell nicht;
// Neo und die Speicherung laufen unveraendert. Ohne experience-Block bleibt alles wie bisher.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createTurnCapture } from "../engine/capture/capture-turn.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { createExperienceGate } from "../lib/setup/experience-levels.js";
import { generateSummary } from "../lib/text-utils.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const route = { kind: "direct-override", baseUrl: "http://127.0.0.1:1/v1", model: "m", apiKey: "k" };
const SESSION = "agent:main:telegram:direct:42";
const TURNS = [
  "Wir planen die Migration der Datenbank am Montag und brauchen vorher ein Backup.",
  "Verstanden, ich lege das Backup für Montag früh an und melde mich danach.",
  "Danach testen wir den Rollback gemeinsam, damit nichts schiefgehen kann.",
  "Gut, den Rollback-Test setze ich direkt nach der Migration an.",
];
// Ueber captureMaxChars: loest die Zusammenfassung per LLM aus, wenn das Zusammenfuehren an ist.
const OVERSIZE = `Zusammenfassung des Projekts. ${"Der Umzug der Datenbank braucht Zeit und Sorgfalt. ".repeat(20)}`;
// Mehrere unabhaengige Aussagen: das Decision-Modell darf die Aufteilung entscheiden.
const MULTI = [
  "Ammonplaetzchen DDR 1959",
  "- 250 g Mehl\n- 125 g weiche Butter\n- 125 g Zucker\n- 2 Eier\n- 1 Prise Salz",
  "- 7 g Hirschhornsalz\n- 2 EL kaltes Wasser",
  "1. Butter, Zucker, Salz cremig schlagen, Eier einzeln unterruehren, Mehl unterheben.\n2. Hirschhornsalz in den 2 EL kaltem Wasser aufloesen und zum Teig geben.\n3. Haeufchen auf ein gefettetes Blech setzen.\n4. 180 Grad, 12 bis 15 Minuten.",
].join("\n\n");

const msg = (content, role = "user") => ({ role, content });
const messages = [msg(TURNS[0]), msg(TURNS[1], "assistant"), msg(OVERSIZE), msg(MULTI), msg(TURNS[2]), msg(TURNS[3], "assistant")];

async function captureUnder(raw, extraCfg = {}, hooks = {}) {
  const neoRoot = makeTempDir("xp-capture-neo-");
  const store = createNeoStore(neoRoot, "main", { hookAgentId: "main" });
  const baseDbPath = makeTempDir("xp-capture-db-");
  const counts = { llm: 0, summarize: 0, jev: 0, neo: 0, stored: 0, episodes: 0 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    counts.jev += 1;
    return { ok: true, status: 200, json: async () => ({ answers: { structure: { choice: "independent", confidence: 1 } } }) };
  };
  const cfg = { captureMaxChars: 700, captureChunkingMode: "automatisch", captureChunkingJev: { apiKey: "jev-test-key" }, ...extraCfg };
  const gate = raw ? createExperienceGate({ cfg, readRaw: () => raw }) : null;
  const rows = [];
  const db = {
    search: async () => [],
    findCaptureRowsBySourceMessageId: async () => [],
    store: async (row) => { rows.push(row); counts.stored += 1; },
    update: async () => {},
  };
  const logger = { info() {}, debug() {}, warn() {} };
  try {
    const handler = createTurnCapture({
      cfg,
      baseDbPath,
      reminderAutoExtract: Boolean(hooks.onReminderSaved),
      neoRoot,
      neoCfg: {},
      neoEnabled: true,
      mergingEnabled: hooks.mergingEnabled ?? true,
      skillMinerEnabled: false,
      metaCognitionEnabled: false,
      host: { logger, config: () => ({ agents: { list: [{ id: "main" }] } }), ...(hooks.capabilities ? { capabilities: hooks.capabilities } : {}) },
      pool: { withDb: async (_agent, work) => work(db) },
      runtimeScheduler: { enqueueCapture: async (_a, _o, work) => work() },
      workspacePolicyGuard: { automatic: () => ({ allowed: true }) },
      embeddingCleanTextCfg: { enabled: true, stripSpeaker: false },
      embeddings: { embed: async () => [0, 1] },
      epistemicCutoffBoot: { ok: true },
      classifyEmotionForStore: async () => ({ emotion: {}, emotionStatus: "final" }),
      emotionalPool: { snapshot: () => ({}), describe: () => null },
      generateSummary,
      summaryMaxWords: 2,
      runSpeakerProposalPipeline: async () => {},
      textSuggestsGroupOrigin: () => false,
      waitForTimeoutSettlement: async () => ({ status: "fulfilled" }),
      rememberNeoWorkspace: () => "main",
      getNeoStore: () => store,
      neoWorkerRuntime: { runNeoAgentEnd: async () => { counts.neo += 1; return null; } },
      snapshotNeoMessages: (list) => list,
      snapshotNeoString: (v) => (typeof v === "string" ? v : ""),
      neoWorkspaceAliases: {},
      memoryWorkspaceAliases: {},
      neoEmbeddingAutoDrainEnabled: false,
      resolveTemperamentName: () => "ausgewogen",
      summarizeForCapture: async (text) => { counts.summarize += 1; return text.slice(0, 200); },
      callLlm: async () => { counts.llm += 1; return { text: "[]" }; },
      captureSummaryLlmCfg: route,
      conversationInsightsLlmCfg: route,
      dreamNarrativeLlmCfg: route,
      dreamEchoLlmCfg: route,
      personaVoiceLlmCfg: route,
      episodeExtractionLlmCfg: route,
      experienceGate: gate,
    });
    hooks.beforeCapture?.({ raw, gate, db });
    await handler(
      { success: true, runId: "r-xp", sessionKey: SESSION, messages: hooks.messages || messages },
      { agentId: "main", sessionKey: SESSION, senderId: "42", workspaceDir: makeTempDir("xp-capture-ws-") },
      { incognitoClassified: true, onReminderSaved: hooks.onReminderSaved, agentContext: { origin: "user" }, memoryCtx: { agentId: "main" }, ...(hooks.reminderRuntime ? { reminderRuntime: hooks.reminderRuntime } : {}) },
    );
    // Nachlaufende Arbeit (Light Dream, Episoden) laeuft ohne Warteschlange fire-and-forget.
    await new Promise((resolve) => setTimeout(resolve, 150));
    counts.episodes = createNeoStore(neoRoot, "main").readEpisodes(50, { agentId: "main" }).length;
  } finally {
    globalThis.fetch = originalFetch;
  }
  return { counts, rows };
}

describe("agent_end capture under an experience level", () => {
  it("without an experience block behaves as before: summarise, chunk with the decision model, LLM post-turn work", async () => {
    const plain = await captureUnder(null);
    const emptyBlock = await captureUnder({});
    assert.ok(plain.counts.stored > 0, "rows are stored");
    assert.ok(plain.counts.summarize >= 1, "oversize text is summarised by the LLM");
    assert.ok(plain.counts.jev >= 1, "captureChunkingMode automatisch asks the decision model");
    assert.ok(plain.counts.llm >= 1, "episode or dream LLM runs");
    assert.ok(plain.counts.episodes >= 1);
    assert.equal(plain.counts.neo, 1);
    assert.equal(emptyBlock.counts.summarize, plain.counts.summarize);
    assert.equal(emptyBlock.counts.jev, plain.counts.jev);
    assert.equal(emptyBlock.counts.llm, plain.counts.llm);
    assert.equal(emptyBlock.counts.stored, plain.counts.stored);
  });

  it("aware: no LLM call, no decision-model call; Neo and storage run as usual", async () => {
    const plain = await captureUnder(null);
    const aware = await captureUnder({ experience: { level: "aware" } });
    assert.equal(aware.counts.llm, 0, "no merging, persona or episode LLM");
    assert.equal(aware.counts.summarize, 0, "no summary LLM for oversize text");
    assert.equal(aware.counts.jev, 0, "captureChunking needs accurate");
    assert.equal(aware.counts.neo, 1, "neo belongs to aware and still runs");
    assert.ok(aware.counts.episodes >= 1, "episodes are extracted inline without the LLM");
    assert.ok(aware.counts.stored > 0, "capture itself is untouched");
    assert.ok(plain.counts.stored > 0);
  });

  it("a switch from unchosen to accurate enables the decision-model chunking without a restart", async () => {
    const raw = {};
    const result = await captureUnder(raw, { captureChunkingMode: undefined }, {
      beforeCapture({ gate }) {
        raw.experience = { level: "accurate" };
        gate.invalidate();
      },
    });
    assert.ok(result.counts.jev >= 1, "the decider built under an unchosen level is used after the switch");
    const stayed = await captureUnder({}, { captureChunkingMode: undefined });
    assert.equal(stayed.counts.jev, 0, "without a level and without the mode nothing changes");
  });

  it("a decision provider switched from off to on at run time enables the chunking decider built at start", async () => {
    const raw = { experience: { level: "accurate" } };
    const startOff = { decisionModel: { provider: "off" }, captureChunkingMode: undefined };
    const stillOff = await captureUnder(raw, startOff, { reminderRuntime: { reminders: {}, decisionModel: { provider: "off" }, localDecision: { ready: false } } });
    assert.equal(stillOff.counts.jev, 0, "the live configuration says off");
    const switched = await captureUnder(raw, startOff, { reminderRuntime: { reminders: {}, decisionModel: undefined, localDecision: { ready: false } } });
    assert.ok(switched.counts.jev >= 1, "the live configuration allows it again");
  });

  it("merging switched off in the config plus deferred post-turn work: aware and accurate still extract episodes inline", async () => {
    const deferred = { mergingEnabled: false, capabilities: { postTurnRefineScheduled: true } };
    const cfgDeferred = { runtime: { deferPostTurnLlm: true } };
    for (const level of ["aware", "accurate"]) {
      const result = await captureUnder({ experience: { level } }, cfgDeferred, deferred);
      assert.ok(result.counts.episodes >= 1, `${level}: the job post-turn-refine does not run, so the episodes are not left in the queue`);
    }
  });

  it("accurate: still no LLM post-turn work, the decision model may chunk", async () => {
    const accurate = await captureUnder({ experience: { level: "accurate" } });
    assert.equal(accurate.counts.llm, 0);
    assert.equal(accurate.counts.summarize, 0);
    assert.ok(accurate.counts.jev >= 1, "captureChunking is part of accurate");
    assert.equal(accurate.counts.neo, 1);
    assert.ok(accurate.counts.stored > 0);
  });

  it("active matches the unchosen installation for the merging-bound work", async () => {
    const plain = await captureUnder(null);
    const active = await captureUnder({ experience: { level: "active" } });
    assert.ok(active.counts.summarize >= 1);
    assert.ok(active.counts.llm >= 1);
    assert.equal(active.counts.neo, 1);
    assert.equal(active.counts.stored, plain.counts.stored);
  });

  it("a per-agent row beats the global level", async () => {
    const lowered = await captureUnder({ experience: { level: "alive", agents: { main: "aware" } } });
    assert.equal(lowered.counts.llm, 0);
    assert.equal(lowered.counts.summarize, 0);
    assert.equal(lowered.counts.jev, 0);
  });
});

it("N49-2-5 wake the reminder sender exactly once after a confirmed late insert", async () => {
  for (const preInsert of [false, true]) {
    const saves = [];
    let inserted;
    await captureUnder(null, { decisionModel: { provider: "off" } }, {
      messages: [msg("Please remind me in seven minutes to switch the lamp off.")],
      beforeCapture({ db }) {
        db.table = { query() { return this; }, where() { return this; }, limit() { return this; }, async toArray() { return []; } };
        db.store = async row => {
          if (row.memoryKind !== "reminder") return;
          inserted = row.id;
          throw Object.assign(new Error("timeout"), { label: "MemoryDB.store", preInsert });
        };
      },
      onReminderSaved: (id, saved) => saves.push([id, saved.id]),
    });
    assert.ok(inserted);
    assert.deepEqual(saves, preInsert ? [] : [["main", inserted]]);
  }
});
