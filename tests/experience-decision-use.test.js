// 7.26.0: Was ein Agent mit dem Decision-Modell tut, richtet sich nach seiner
// Stufe. Das Modell selbst (JEV / lokal / aus) bleibt eine globale Wahl.
import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import {
  chunkingModeAuto,
  createExperienceGate,
  decisionModelAllowsJev,
  decisionUseEnabled,
} from "../lib/setup/experience-levels.js";
import { createJevEmotionRuntime, createSharedJevEmotionalPool } from "../lib/jevEmotionRuntime.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const gateOver = (raw) => createExperienceGate({ cfg: resolveEffectiveConfig(raw), readRaw: () => raw });
const modeAt = (raw, agentId = "main") => chunkingModeAuto(gateOver(raw), resolveEffectiveConfig(raw), agentId);

test("Capture-Aufteilung: ohne Stufe wie bisher, mit Stufe ab genau automatisch, wenn der Modus nicht gesetzt ist", () => {
  assert.equal(modeAt({}), false, "Bestand ohne Stufe: Standardmodus beides");
  assert.equal(modeAt({ captureChunkingMode: "automatisch" }), true, "ausdruecklich automatisch ohne Stufe");
  assert.equal(modeAt({ experience: { level: "leicht" } }), false);
  assert.equal(modeAt({ experience: { level: "genau" } }), true);
  assert.equal(modeAt({ experience: { level: "mitdenkend" } }), true);
  assert.equal(modeAt({ experience: { level: "komplett" } }), true);
});

test("Capture-Aufteilung: ein ausdruecklich gesetzter Modus gewinnt gegen die Stufe", () => {
  assert.equal(modeAt({ captureChunkingMode: "beides", experience: { level: "komplett" } }), false);
  assert.equal(modeAt({ captureChunkingMode: "geteilt", experience: { level: "komplett" } }), false);
  assert.equal(modeAt({ captureChunkingMode: "automatisch", experience: { level: "leicht" } }), false, "die Stufe darf einen ausdruecklichen automatisch zurueckhalten");
  assert.equal(modeAt({ captureChunkingMode: "automatisch", experience: { level: "genau" } }), true);
});

test("Capture-Aufteilung: die Stufe gilt je Agent", () => {
  const raw = { experience: { level: "komplett", agents: { quiet: "leicht" } } };
  assert.equal(modeAt(raw, "main"), true);
  assert.equal(modeAt(raw, "quiet"), false);
});

test("Capture-Aufteilung: ohne Gate bleibt der Config-Wert", () => {
  assert.equal(chunkingModeAuto(null, { captureChunkingMode: "automatisch" }, "main"), true);
  assert.equal(chunkingModeAuto(null, { captureChunkingMode: "beides" }, "main"), false);
});

test("das globale Decision-Modell aus (parser) oder lokal schliesst den Cloud-Entscheider aus", () => {
  assert.equal(decisionModelAllowsJev({}), true);
  for (const decider of ["auto", "jev", "typesafe"]) assert.equal(decisionModelAllowsJev({ reminders: { decider } }), true, decider);
  for (const decider of ["parser", "local"]) assert.equal(decisionModelAllowsJev({ reminders: { decider } }), false, decider);
});

test("Nutzung des Decision-Modells je Stufe: Reminder immer, Aufteilung und Recall-Filter ab genau, Emotion ab mitdenkend", () => {
  const expected = {
    leicht: { reminder: true, captureChunking: false, jevRecallFilter: false, jevEmotion: false },
    genau: { reminder: true, captureChunking: true, jevRecallFilter: true, jevEmotion: false },
    mitdenkend: { reminder: true, captureChunking: true, jevRecallFilter: true, jevEmotion: true },
    komplett: { reminder: true, captureChunking: true, jevRecallFilter: true, jevEmotion: true },
  };
  for (const [level, uses] of Object.entries(expected)) {
    for (const [use, want] of Object.entries(uses)) {
      assert.equal(decisionUseEnabled({}, "main", use, { raw: { experience: { level } } }), want, `${level}/${use}`);
    }
  }
  for (const use of ["reminder", "captureChunking", "jevRecallFilter", "jevEmotion"]) {
    assert.equal(decisionUseEnabled({}, "main", use, { raw: {} }), true, `ohne Stufe: ${use}`);
  }
});

async function jevFixture(t, raw, agentId) {
  const root = makeTempDir("xp-jev-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { baseDbPath: root, emotion: { jev: { enabled: true, mode: "active", agents: { [agentId]: true } } } };
  const inputs = [];
  const accepted = { ok: true, reaction: { joy: 0.8, sadness: 0, anger: 0, fear: 0, disgust: 0, surprise: 0.2, trust: 0.7, anticipation: 0.5 }, confidence: 0.9, sections: [] };
  const runtime = createJevEmotionRuntime({
    config,
    emotionalPool: createSharedJevEmotionalPool(config),
    isEligible: () => true,
    assessor: async (input) => { inputs.push(input); return accepted; },
    experienceGate: raw === null ? null : gateOver(raw),
  });
  t.after(() => runtime.endRun({}, {}));
  const ctx = { agentId, sessionKey: `agent:${agentId}:telegram:1`, sessionId: "s1", runId: "r1", workspaceDir: root };
  const event = { currentUserMessage: "Ja!", currentUserMessageId: "m1", prompt: "assembled prompt" };
  return { runtime, ctx, event, inputs };
}

test("JEV-Emotion: ein beliebiger Agent im Modus active wird ab mitdenkend bewertet, darunter nicht", async (t) => {
  const below = await jevFixture(t, { experience: { level: "genau" } }, "eva");
  assert.equal(await below.runtime.beforePrompt(below.event, below.ctx), undefined);
  assert.deepEqual(below.inputs, [], "kein Aufruf des Entscheiders unter mitdenkend");

  const at = await jevFixture(t, { experience: { level: "mitdenkend" } }, "eva");
  const result = await at.runtime.beforePrompt(at.event, at.ctx);
  assert.match(result.prependContext, /current meaning and intent/i);
  assert.equal(at.inputs.length, 1);

  const none = await jevFixture(t, {}, "eva");
  assert.ok((await none.runtime.beforePrompt(none.event, none.ctx))?.prependContext, "ohne Stufe wie bisher");
});

test("JEV-Emotion: unter mitdenkend gehoert die Stimmung dem Altpfad, sie steht nicht still", async (t) => {
  const below = await jevFixture(t, { experience: { level: "leicht" } }, "eva");
  assert.equal(below.runtime.captureLegacyOwnership("eva")(), true, "der Altpfad darf schreiben");
  const at = await jevFixture(t, { experience: { level: "komplett" } }, "eva");
  assert.equal(at.runtime.captureLegacyOwnership("eva")(), false, "bei active gehoert sie Jev");
  const plain = await jevFixture(t, null, "eva");
  assert.equal(plain.runtime.captureLegacyOwnership("eva")(), false);
});

test("JEV-Emotion: ein Stufenwechsel wirkt beim naechsten Aufruf, ohne neue Runtime", async (t) => {
  let raw = { experience: { level: "leicht" } };
  const root = makeTempDir("xp-jev-live-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { baseDbPath: root, emotion: { jev: { enabled: true, mode: "active", agents: { eva: true } } } };
  const gate = createExperienceGate({ cfg: resolveEffectiveConfig(config), readRaw: () => raw, ttlMs: 0 });
  const runtime = createJevEmotionRuntime({ config, emotionalPool: createSharedJevEmotionalPool(config), isEligible: () => true, assessor: async () => null, experienceGate: gate });
  t.after(() => runtime.endRun({}, {}));
  assert.equal(runtime.captureLegacyOwnership("eva")(), true);
  raw = { experience: { level: "mitdenkend" } };
  assert.equal(runtime.captureLegacyOwnership("eva")(), false);
});
