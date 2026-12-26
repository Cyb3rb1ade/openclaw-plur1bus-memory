// The word lists behind the mood of very short prompts (updateFromMessages).
import assert from "node:assert/strict";
import { test } from "node:test";
import { EmotionalState } from "../lib/emotional-state.js";

test("words with umlauts and emoji move the mood like any other word", () => {
  for (const [content, dimension] of [["so ein Ärger", "anger"], ["mir ist übel", "disgust"], ["👍", "joy"], ["so ein Frust", "anger"]]) {
    const state = new EmotionalState();
    const before = state.current[dimension];
    state.updateFromMessages([{ role: "user", content }]);
    assert.ok(state.current[dimension] > before + 0.05, content);
  }
  const state = new EmotionalState();
  state.updateFromMessages([{ role: "user", content: "Gutachten und Planung" }]);
  assert.ok(state.current.joy <= state.baseline.joy, "parts of a longer word do not count");
});
