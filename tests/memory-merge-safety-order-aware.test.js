import { describe, it } from "node:test";
import assert from "node:assert";
import { hasMeaningfulDifference, isSafeDuplicate } from "../lib/memory-merge-safety.js";

// Role reversal = the SAME significant-token multiset in a DIFFERENT order
// ("Erik->Eva" vs "Eva->Erik"). That is a distinct fact, not a duplicate.
// A genuinely different token (extra/synonym word) is NOT a role reversal and
// must keep flowing through the existing tech-synonym / merge logic.

describe("hasMeaningfulDifference — order awareness", () => {
  it("flags role-reversed text (same tokens, different order)", () => {
    assert.strictEqual(hasMeaningfulDifference("Erik überweist Eva 50€", "Eva überweist Erik 50€"), true);
    assert.strictEqual(hasMeaningfulDifference("Eva liebt Erik", "Erik liebt Eva"), true);
  });
  it("does not flag an added article (same significant tokens, same order)", () => {
    assert.strictEqual(hasMeaningfulDifference("Projekt Alpha nutzt Auth-Service", "Projekt Alpha nutzt den Auth-Service"), false);
  });
  it("does not flag a tech synonym with an extra token as a reorder", () => {
    assert.strictEqual(hasMeaningfulDifference("Projekt Alpha nutzt Node 20.", "Projekt Alpha nutzt Node.js 20."), false);
  });
});

describe("isSafeDuplicate — order awareness", () => {
  it("does NOT treat role-reversed facts as duplicates", () => {
    assert.strictEqual(isSafeDuplicate("Erik überweist Eva 50€", "Eva überweist Erik 50€"), false);
    assert.strictEqual(isSafeDuplicate("Eva liebt Erik", "Erik liebt Eva"), false);
  });
  it("still treats an added article as a duplicate", () => {
    assert.strictEqual(isSafeDuplicate("Projekt Alpha nutzt Auth-Service", "Projekt Alpha nutzt den Auth-Service"), true);
  });
});

it("T2-14 keeps operators, signs and decimal forms in dedupe and synthesis", async () => {
  const safety = await import("../lib/memory-merge-safety.js");
  for (const [a,b] of [["> 5","< 5"], ["+5","-5"], ["1.5","1,5"], ["≤5","<5"], ["-5","5"]]) {
    const left = "Grenzwert " + a, right = "Grenzwert " + b;
    assert.equal(safety.isSafeDuplicate(left, right), false);
    assert.equal(safety.hasMeaningfulDifference(left, right), true);
    assert.equal(safety.validateMergedTextPreservesFacts(left, left, right), false);
  }
});

it("T2-4 a manual synthesis keeps a confidential sidecar verdict and its source without inheriting LLM approval", async () => {
  const { synthesisSensitivity } = await import("../lib/memory-merge-safety.js");
  const rows = [{ id: "original", sensitivity: "banal" }, { sensitivity: "personal" }];
  const store = { lookup: id => id === "original" ? { sensitivity: "confidential", source: "llm" } : null };
  assert.deepEqual(synthesisSensitivity(rows, "The export starts at midnight.", store),
    { sensitivity: "confidential", sensitivitySource: "llm" });
  assert.deepEqual(synthesisSensitivity(rows, "The export starts at midnight.", { lookup: () => ({ sensitivity: "banal", source: "llm" }) }),
    { sensitivity: "personal", sensitivitySource: "rules" });
});

it("T2-14 preserves right-hand comparisons and value/unit assignments", async () => {
  const { validateMergedTextPreservesFacts: valid } = await import("../lib/memory-merge-safety.js");
  const a = "5 < Temperatur", b = "5 > Temperatur";
  assert.equal(isSafeDuplicate(a, b), false);
  assert.equal(hasMeaningfulDifference(a, b), true);
  assert.equal(valid(a, a, b), false);
  assert.equal(valid("Breite 5 cm", "Höhe 6 mm", "Breite 6 mm und Höhe 5 cm"), false);
  assert.equal(valid("Breite 5 cm", "Höhe 6 mm", "Breite 5 cm und Höhe 6 mm"), true);
});
