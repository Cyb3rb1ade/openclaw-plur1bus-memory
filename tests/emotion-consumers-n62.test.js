/**
 * tests/emotion-consumers-n62.test.js — readers of mood and stored feelings.
 * N62-D-2: a memory without any feeling counted as joyful.
 * N62-D-3: `disgust` was missing in episodes.
 * N62-D-4: a mood at rest was reported as "joy" (first of eight equal values).
 * N62-D-5: `disgust` had no display name.
 * N62-D-6: a mood of sadness, fear or disgust was no mismatch for a joyful pattern.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { filterPatternCandidates } from "../lib/continuity-gate.js";
import { deserializeEmotionalValence, EMOTION_DIMENSIONS, inferEmotionalValence } from "../lib/emotion.js";
import { EmotionalState } from "../lib/emotional-state.js";
import { applyEnrichment, calculateVividness, createEpisode } from "../lib/episodes.js";
import { t } from "../lib/i18n.js";
import { OverlayGenerator } from "../lib/overlay-generator.js";

const TURNS = [
  { id: "a", role: "user", text: "Das Essen dort war widerlich.", createdAt: "2026-12-23T20:30:00Z" },
  { id: "b", role: "assistant", text: "Verstanden, ich merke es mir.", createdAt: "2026-12-23T20:35:00Z" },
];
const DETAILS = { joy: 0.3, trust: 0.45, anticipation: 0.2, sadness: 0.1, disgust: 0.02, anger: 0.1, fear: 0.05, surprise: 0.1 };

async function overlayCalls(emotionalValence, currentRegister) {
  let calls = 0;
  const generator = new OverlayGenerator({ enabled: true, llm: async () => { calls++; return "no shift"; } });
  await generator.generate({
    memory: { id: "m1", text: "Der Zahnarzttermin ist am Dienstag um 14 Uhr.", emotionalValence },
    conversationContext: "Wann ist der Termin beim Zahnarzt?",
    relevanceScore: 0.95,
    currentRegister,
  });
  return calls;
}

describe("N62-D-2: overlays need a real difference of feelings", () => {
  it("a memory without any feeling asks no model", async () => {
    for (const register of ["sadness", "anger", "fear", "joy"]) {
      assert.equal(await overlayCalls(deserializeEmotionalValence(""), register), 0, register);
    }
  });

  it("a joyful memory in a sad mood and a memory of disgust in a joyful mood still do", async () => {
    assert.equal(await overlayCalls(deserializeEmotionalValence("joy:0.80"), "sadness"), 1);
    assert.equal(await overlayCalls(deserializeEmotionalValence("disgust:0.80"), "joy"), 1);
    assert.equal(await overlayCalls(deserializeEmotionalValence("joy:0.80"), "disgust"), 1);
  });
});

describe("N62-D-3: episodes know disgust", () => {
  it("takes it from the mood", () => {
    const mood = { label: "abgeneigt", dominant: "disgust", intensity: "hoch", details: { ...DETAILS, disgust: 0.8 } };
    const episode = createEpisode(TURNS, { mood });
    assert.equal(episode.emotionalDominant, "disgust");
    assert.equal(episode.emotionalIntensity, 0.8);
    assert.deepEqual(Object.keys(episode.emotionalTone), EMOTION_DIMENSIONS);
  });

  it("takes it from the turns and from the model", () => {
    const fromTurns = createEpisode(TURNS.map(turn => ({ ...turn, emotionalValence: "disgust:0.60" })));
    assert.equal(fromTurns.emotionalDominant, "disgust");
    const enriched = applyEnrichment(createEpisode(TURNS), { title: "Essen", emotion: "disgust", emotionIntensity: "hoch" });
    assert.equal(enriched.emotionalDominant, "disgust");
    assert.equal(enriched.emotionalTone.disgust, enriched.emotionalIntensity);
  });

  it("leaves the vividness of older episodes as it is", () => {
    const { disgust: _, ...seven } = DETAILS;
    const episode = { startTime: "2020-01-01T00:00:00Z", durationMinutes: 0, replayCount: 0 };
    const average = Object.values(seven).reduce((a, b) => a + b, 0) / 7;
    assert.equal(calculateVividness({ ...episode, emotionalTone: seven }), average * 0.3);
    assert.equal(calculateVividness({ ...episode, emotionalTone: { ...seven, disgust: 0 } }), average * 0.3);
  });
});

describe("N62-D-4: a mood at rest is no feeling", () => {
  it("reports neutral at the baseline", () => {
    const mood = new EmotionalState().describeMood();
    assert.equal(mood.label, "ausgeglichen");
    assert.equal(mood.dominant, "neutral");
  });

  it("does not add a basic emotion to a nuance", () => {
    const state = new EmotionalState();
    state.applyEmotionScore(inferEmotionalValence("Ich fühle mich einsam"));
    const mood = state.describeMood();
    assert.equal(mood.label, "einsam");
    assert.equal(mood.dominant, "neutral");
    assert.equal(mood.emoji, "🌑");
  });

  it("still names a real feeling next to the nuance", () => {
    const state = new EmotionalState();
    state.applyEmotionScore({ joy: 0.9, emotionalIntensity: 0.9, nuances: [{ label: "gratitude", intensity: 0.8 }] });
    const mood = state.describeMood();
    assert.equal(mood.label, "dankbar und fröhlich");
    assert.equal(mood.dominant, "joy");
  });

  it("does not hold back a pattern as unfitting", () => {
    const pattern = { pattern: { id: "p1", emotionalTrajectory: "conflict to relief" }, score: 0.9 };
    const currentRegister = new EmotionalState().describeMood().dominant;
    assert.equal(filterPatternCandidates(pattern, { currentRegister, sessionState: {} }), pattern);
    assert.equal(filterPatternCandidates(pattern, { currentRegister: "joy", sessionState: {} }), null);
  });
});

it("N62-D-5: every feeling of a mood has a display name", () => {
  for (const lang of ["de", "en"]) for (const dim of [...EMOTION_DIMENSIONS, "neutral"]) {
    const key = `emotion.${dim}`;
    assert.notEqual(t(key, { lang }), key, `${lang} ${key}`);
  }
});

it("N62-D-6: a joyful pattern does not surface in a negative mood", () => {
  const pattern = { pattern: { id: "p1", emotionalTrajectory: "growing joy" }, score: 0.9 };
  for (const currentRegister of ["sadness", "fear", "disgust", "anger"]) {
    assert.equal(filterPatternCandidates(pattern, { currentRegister, sessionState: {} }), null, currentRegister);
  }
  assert.equal(filterPatternCandidates(pattern, { currentRegister: "neutral", sessionState: {} }), pattern);
});
