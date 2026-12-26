// N61-D-1 and N61-D-3: a text without a feeling must not carry one, and the
// word lists of the simple mood count every word once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EMOTION_DIMENSIONS, EmotionEngine, deserializeEmotionalValence, inferEmotionalValenceAsync, serializeEmotionalValence } from "../lib/emotion.js";
import { EmotionalState } from "../lib/emotional-state.js";
import { Tier2TransformerClassifier } from "../lib/tier2-transformer.js";

const NEUTRAL = ["Der Server läuft auf Port 8080.", "Der Termin ist am Dienstag um neun Uhr.", "Bitte sortiere die Liste nach Datum."];
const noTier3 = { skipTier3: true };
const labels = (text) => new Tier2TransformerClassifier().classify(text).emotion_labels;

test("neutral messages leave the mood where it is when tier 3 is off", async () => {
  for (const profile of [{}, { baseline: { joy: 0.35, trust: 0.5 }, sensitivity: 1.5, decayMultiplier: 1.3 }]) {
    const state = new EmotionalState(profile);
    const before = state.describeMood();
    for (const text of [...NEUTRAL, ...NEUTRAL]) state.applyEmotionScore(await inferEmotionalValenceAsync(text, "user", null, noTier3));
    const after = state.describeMood();
    assert.deepEqual([after.label, after.dominant, after.trend], [before.label, before.dominant, before.trend]);
    for (const dim of EMOTION_DIMENSIONS) assert.ok(Math.abs(state.current[dim] - state.baseline[dim]) < 0.001, dim);
  }
});

test("a neutral text is stored without feelings", async () => {
  for (const text of NEUTRAL) {
    const valence = await inferEmotionalValenceAsync(text, "user", null, noTier3);
    assert.equal(valence.emotionalDominant, "neutral");
    assert.equal(valence.emotionalIntensity, 0);
    assert.equal(serializeEmotionalValence(valence), "");
  }
});

test("tier 2 reports the classes with a keyword only, in the former proportion", () => {
  assert.deepEqual(labels("Der Server läuft."), { anger: 0, disgust: 0, fear: 0, joy: 0, neutral: 1, sadness: 0, surprise: 0 });
  const mixed = labels("happy glad sad");
  assert.deepEqual(Object.keys(mixed).filter(label => mixed[label] > 0), ["joy", "sadness"]);
  assert.ok(Math.abs(mixed.joy / mixed.sadness - Math.E) < 1e-9);
  assert.ok(mixed.joy < 0.5, "the other classes still take their share of the total");
});

test("tier 2 names no second feeling that is not in the text", () => {
  const tier2 = new Tier2TransformerClassifier();
  const pair = (text) => { const { primary_emotion, secondary_emotion } = tier2.classify(text); return [primary_emotion, secondary_emotion]; };
  assert.deepEqual(pair("Der Server läuft."), ["neutral", null]);
  assert.deepEqual(pair("happy"), ["joy", null]);
  assert.deepEqual(pair("sad and happy"), ["joy", "sadness"]);
  assert.deepEqual(pair("happy happy sad and a panic"), ["joy", "fear"]);
});

test("tier 3 is asked for the same texts as before", async () => {
  const asked = [];
  const engine = new EmotionEngine({ tier3: { enabled: true, callLlm: async (messages) => { asked.push(messages[1].content); return ""; } } });
  for (const text of [...NEUTRAL, "furious panic", "Hallo"]) await engine.analyze(text);
  assert.deepEqual(asked, [...NEUTRAL, "Hallo"]);
  assert.equal(new Tier2TransformerClassifier().classify("Der Termin ist am Dienstag um neun Uhr.").confidence, (0.1 / 8) * 1.5 + 0.2);
});

test("a neutral memory stored by 7.29.3 ranks like a new one", () => {
  const boost = (stored) => new EmotionalState().computeRecallBoost({ ...deserializeEmotionalValence(stored), emotionalIntensity: 0 });
  assert.equal(boost("joy:0.14,sadness:0.14,disgust:0.14,anger:0.14,fear:0.14,surprise:0.14"), 1);
  assert.equal(boost(""), 1);
  assert.equal(deserializeEmotionalValence("joy:0.14,sadness:0.14").joy, 0.14);
});

test("every word of a short prompt counts once, up to the limit", () => {
  const joy = (content) => {
    const state = new EmotionalState();
    const before = state.current.joy;
    state.updateFromMessages([{ role: "user", content }]);
    return Math.round((state.current.joy - before) * 1000) / 1000;
  };
  // 0.25 per word, at most 0.8; a message moves the mood by 35 % of it.
  assert.deepEqual(["Hallo", "toll", "toll super", "toll super happy gut"].map(joy), [0, 0.088, 0.175, 0.28]);
});
