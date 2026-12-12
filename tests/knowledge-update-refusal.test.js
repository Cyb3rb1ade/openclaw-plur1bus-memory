/**
 * 7.27.2: Haiku refused the compaction prompt ("I can't produce this
 * consolidation ...", 12.12.2026) and the refusal was cached for 24 h.
 * Now: refusal detection in the acceptance check, no caching of rejected
 * results, and a prompt that is a plain editing task.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { assessCompactionResult, assessKnowledgeBodyShape } from "../lib/knowledge-update-budget.js";
import { LLM_RESULT_CACHE_PURPOSES, createLlmResultCache } from "../lib/llm-result-cache.js";

const REFUSAL_1 = "I can't produce this consolidation faithfully in the space available: the source body is very long (roughly 90 entries across a dozen unrelated domains), and a real merge that loses no facts and lands at 150 lines or fewer would require reproducing the full text in restructured form, which would run ...";
const REFUSAL_2 = "I can't produce this consolidation from what was provided. The body you pasted is the chat text itself rather than a KNOWLEDGE.md file I can read from disk, and I haven't been able to verify its full contents against the 67-line, 24,729-character size you described. Rather than return a condensed ve...";

const body = () => ["## Infrastruktur", ...Array.from({ length: 66 }, (_, i) => `- **2026-11-${String((i % 28) + 1).padStart(2, "0")}**: Eintrag ${i} ${"Infrastruktur Planung ".repeat(16)}`)].join("\n");
const goodCompaction = (b) => {
  const lines = b.split("\n");
  const keep = lines.filter((_, i) => i % 5 !== 1 && i % 5 !== 3 || i === 0);
  return keep.join("\n");
};

test("both live refusal texts are rejected as reason=refusal", () => {
  const b = body();
  assert.ok(b.length > 20_000);
  for (const text of [REFUSAL_1, REFUSAL_2]) {
    assert.deepEqual(assessCompactionResult({ currentBody: b, compactedBody: text, stopReason: "stop" }), { ok: false, reason: "refusal" });
  }
});

test("refusal phrasing in English and German, prose start, and a bullet-poor answer", () => {
  const b = body();
  for (const text of ["I cannot do that.\n# Wissen\n- a", "I'm unable to help.", "Ich kann das nicht.", "Sorry, no.", "Here is the consolidated file:\n# Wissen"]) {
    assert.equal(assessKnowledgeBodyShape(b, text).reason, "refusal", text);
  }
  const fewBullets = "# Wissen\n" + "Fliesstext ".repeat(2000) + "\n- eins\n- zwei";
  assert.equal(assessKnowledgeBodyShape(b, fewBullets).reason, "refusal");
});

test("a valid compaction (heading + bullets, ~60 %) is accepted", () => {
  const b = body();
  const ok = goodCompaction(b);
  assert.ok(ok.length / b.length > 0.5 && ok.length / b.length < 0.7, String(ok.length / b.length));
  assert.deepEqual(assessCompactionResult({ currentBody: b, compactedBody: ok, stopReason: "stop" }), { ok: true });
});

test("an unstructured body only gets the phrase check", () => {
  assert.equal(assessKnowledgeBodyShape("y".repeat(1000), "Fliesstext ohne Struktur").ok, true);
  assert.equal(assessKnowledgeBodyShape("y".repeat(1000), "I can't").reason, "refusal");
});

function cacheRequest(b, messages) {
  return {
    scopeId: "main", purpose: LLM_RESULT_CACHE_PURPOSES.KNOWLEDGE_UPDATE, endpoint: "e", credential: "c", model: "m",
    messages, maxTokens: 4000, jsonMode: false, disableThinking: true, headers: {},
    validateResult: (text) => assessCompactionResult({ currentBody: b, compactedBody: text }).ok,
  };
}

test("a rejected compaction result is not cached, a valid one is", async () => {
  const b = body();
  const cache = createLlmResultCache({ enabled: true });
  const msgs = [{ role: "user", content: b }];
  let calls = 0;
  for (const text of [REFUSAL_1, REFUSAL_1]) {
    const r = await cache.getOrCompute(cacheRequest(b, msgs), async () => { calls++; return { text, stopReason: "stop" }; });
    assert.equal(r.text, text);
  }
  assert.equal(calls, 2, "refusal recomputed every time");
  const ok = goodCompaction(b);
  calls = 0;
  for (let i = 0; i < 2; i++) await cache.getOrCompute(cacheRequest(b, [{ role: "user", content: "other" }]), async () => { calls++; return { text: ok, stopReason: "stop" }; });
  assert.equal(calls, 1, "valid compaction cached");
});

test("an already cached refusal is not replayed when the call validates", async () => {
  const b = body();
  const cache = createLlmResultCache({ enabled: true });
  const msgs = [{ role: "user", content: b }];
  const unvalidated = { ...cacheRequest(b, msgs), validateResult: undefined };
  await cache.getOrCompute(unvalidated, async () => ({ text: REFUSAL_2, stopReason: "stop" }));
  let calls = 0;
  const r = await cache.getOrCompute(cacheRequest(b, msgs), async () => { calls++; return { text: goodCompaction(b), stopReason: "stop" }; });
  assert.equal(calls, 1);
  assert.ok(r.text.startsWith("## Infrastruktur"));
});

// --- 7.27.2 review findings --------------------------------------------------
import { assessKnowledgeResult, stripOuterCodeFence } from "../lib/knowledge-update-budget.js";

test("integration: a refusal is rejected even when the stored body is tiny", () => {
  const refusal = "I can’t integrate this because the supplied text is not a file. Please provide it again.";
  for (const currentBody of ["- a thing\n- other thing", "", "- ok"]) {
    assert.deepEqual(assessKnowledgeResult({ currentBody, updatedBody: refusal, stopReason: "stop" }), { ok: false, reason: "refusal" });
  }
  assert.equal(assessKnowledgeResult({ currentBody: "- a\n- b", updatedBody: "- a\n- b\n- c", stopReason: "stop" }).ok, true);
});

test("integration: structured body answered with prose only is rejected", () => {
  const r = assessKnowledgeResult({ currentBody: "# A\n- a", updatedBody: "Alles erledigt, die Datei ist aktuell.", stopReason: "stop" });
  assert.equal(r.reason, "refusal");
});

test("compaction: a body that starts with prose does not force a heading/bullet start", () => {
  const b = ["Stand der Notizen, gepflegt von Bernd.", "", ...Array.from({ length: 30 }, (_, i) => `- Eintrag ${i} ${"x".repeat(40)}`)].join("\n");
  const kept = ["Stand der Notizen, gepflegt von Bernd.", "", ...Array.from({ length: 18 }, (_, i) => `- Eintrag ${i} ${"x".repeat(40)}`)].join("\n");
  assert.deepEqual(assessCompactionResult({ currentBody: b, compactedBody: kept, stopReason: "stop" }), { ok: true });
  // still a refusal when the answer is prose only or opens like a refusal
  assert.equal(assessCompactionResult({ currentBody: b, compactedBody: "Das kann ich so nicht umsetzen.\n".repeat(20), stopReason: "stop" }).reason, "refusal");
  assert.equal(assessCompactionResult({ currentBody: b, compactedBody: "I can't do this.\n" + kept, stopReason: "stop" }).reason, "refusal");
});

test("compaction: an outer code fence is ignored for the check and stripped", () => {
  const b = body();
  const good = goodCompaction(b);
  const fenced = "```markdown\n" + good + "\n```";
  assert.deepEqual(assessCompactionResult({ currentBody: b, compactedBody: fenced, stopReason: "stop" }), { ok: true });
  assert.equal(stripOuterCodeFence(fenced), good);
  assert.equal(stripOuterCodeFence("- a\n```js\nx\n```\n- b"), "- a\n```js\nx\n```\n- b");
  assert.equal(stripOuterCodeFence(undefined), "");
});

test("compaction: body starting with heading still requires heading/bullet first line", () => {
  const b = body();
  assert.equal(assessCompactionResult({ currentBody: b, compactedBody: "Hier ist die Datei:\n" + goodCompaction(b), stopReason: "stop" }).reason, "refusal");
});
