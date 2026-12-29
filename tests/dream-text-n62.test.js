/**
 * tests/dream-text-n62.test.js — texts a dream keeps.
 * N62-D-7: the line fallback removed a leading number from an insight.
 * N62-D-8: a length limit could leave half an emoji in a stored text.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { generateDreamNarrative, storeDreamAsMemory } from "../lib/dreaming/dream-narrative.js";
import { extractKeyInsights, inferBehaviorPatternsFromDream } from "../lib/dreaming/light-dream.js";
import { summarizeClusterWithLlm } from "../lib/dreaming/rem-dream.js";

const turns = [{ id: "t1", role: "user", content: "Was kostet der Vertrag, und wann endet er?" }];
const wellFormed = (text, message) => assert.ok(text.isWellFormed(), message);

it("N62-D-7: an insight keeps the number it starts with", async () => {
  const answer = "49 Euro kostet der Vertrag im Monat.\n1. Der Vertrag endet am 3. Mai.\n- 2027 beginnt ein neuer Vertrag.";
  const { insights } = await extractKeyInsights(turns, {}, async () => answer);
  assert.deepEqual(insights, [
    "49 Euro kostet der Vertrag im Monat.",
    "Der Vertrag endet am 3. Mai.",
    "2027 beginnt ein neuer Vertrag.",
  ]);
});

describe("N62-D-8: no half emoji at a length limit", () => {
  it("dream text", async () => {
    for (const [mode, limit] of [["light", 1800], ["rem", 4000]]) {
      const text = await generateDreamNarrative({ mode, llmCfg: {}, callLlm: async () => "a".repeat(limit - 1) + "😀 und weiter" });
      wellFormed(text, mode);
      assert.equal(text.length, limit - 1);
    }
  });

  it("summary of the dream memory", async () => {
    let row;
    await storeDreamAsMemory({
      db: { store: async (value) => { row = value; } },
      embeddings: { embed: async () => [0, 1] },
      narrative: "b".repeat(149) + "😀 bleibt im Traum stehen.",
      mode: "light",
    });
    wellFormed(row.summary);
  });

  it("behaviour candidate and REM pattern", async () => {
    const content = "Bitte immer " + "c".repeat(187) + "😀 beachten";
    const [candidate] = inferBehaviorPatternsFromDream([{ id: "t1", role: "user", content }]);
    wellFormed(candidate.statement);
    const pattern = await summarizeClusterWithLlm([{ text: "Eine Erinnerung an den Vertrag." }], {}, async () => JSON.stringify({
      patternName: "d".repeat(59) + "😀", description: "e".repeat(299) + "😀", emotionalTrajectory: "f".repeat(99) + "😀", confidence: 0.8,
    }));
    for (const field of ["patternName", "description", "emotionalTrajectory"]) wellFormed(pattern[field], field);
    assert.equal(pattern.patternName, "d".repeat(59));
  });
});
