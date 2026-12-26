import { describe, it } from "node:test";
import assert from "node:assert";

import { computePatternKey, findBestPatternMatch, summarizeClusterWithLlm } from "../lib/dreaming/rem-dream.js";

describe("rem-dream confidence normalization", () => {
  it("preserves explicit zero confidence from the LLM", async () => {
    const pattern = await summarizeClusterWithLlm(
      [{ text: "No clear recurring pattern." }],
      {},
      async () => JSON.stringify({
        patternName: "No clear pattern",
        description: "No reliable pattern emerged.",
        trend: "unknown",
        confidence: 0,
      }),
    );

    assert.strictEqual(pattern.confidence, 0);
  });

  it("reads a pattern that the model wraps in a sentence", async () => {
    const json = JSON.stringify({ patternName: "Moving house", description: "The move comes up daily.", trend: "neu", confidence: 0.8 });
    for (const answer of [json, `\`\`\`json\n${json}\n\`\`\``, `Here is the pattern:\n${json}\nLet me know.`]) {
      assert.strictEqual((await summarizeClusterWithLlm([{ text: "Boxes" }], {}, async () => answer)).patternName, "Moving house");
    }
  });

  it("does not call two patterns the same because both lack topics and people", () => {
    const pattern = (patternName, extra) => {
      const item = { patternName, description: patternName, relatedTopics: [], participants: [], ...extra };
      return { ...item, patternKey: computePatternKey(item) };
    };
    assert.strictEqual(findBestPatternMatch(pattern("Garden"), [pattern("Tax return", { id: "old" })]), null);
    const topic = { relatedTopics: ["garden"] };
    assert.strictEqual(findBestPatternMatch(pattern("Garden", topic), [pattern("Garden again", { id: "old", ...topic })])?.id, "old");
  });
});
