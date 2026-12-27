import { describe, it } from "node:test";
import assert from "node:assert";
import { detectConflicts } from "../lib/shared-memory.js";

describe("shared-memory detectConflicts limits", () => {
  it("returns identical results for small inputs", () => {
    const memories = [
      { id: "a", text: "user prefers dark mode", createdAt: 1000 },
      { id: "b", text: "user prefers dark mode", createdAt: 2000 },
      { id: "c", text: "deploy target is staging", createdAt: 3000 },
      { id: "d", text: "user likes dark mode", createdAt: 4000 },
    ];
    const withLimit = detectConflicts(memories, { maxCandidates: 10, maxConflicts: 100 });
    const withoutLimit = detectConflicts(memories);
    assert.strictEqual(withLimit.length, withoutLimit.length);
    assert.deepStrictEqual(
      withLimit.map((c) => c.entries.map((e) => e.id).sort().join("-")),
      withoutLimit.map((c) => c.entries.map((e) => e.id).sort().join("-")),
    );
  });

  it("caps candidates deterministically by createdAt", () => {
    const memories = Array.from({ length: 20 }, (_, i) => ({
      id: `id-${i}`,
      text: `text ${i % 5 === 0 ? "overlap" : "unique"} ${i}`,
      createdAt: i * 1000,
    }));
    const conflicts = detectConflicts(memories, { maxCandidates: 10 });
    // Deterministic: newest 10 candidates (ids 10..19) are compared.
    const involvedIds = new Set();
    for (const c of conflicts) {
      for (const e of c.entries) involvedIds.add(e.id);
    }
    for (const id of involvedIds) {
      const num = Number(id.split("-")[1]);
      assert.ok(num >= 10, `expected only ids >= 10, got ${id}`);
    }
  });

  it("bounds pair comparisons for large inputs", () => {
    let reads = 0;
    const memories = Array.from({ length: 2000 }, (_, i) => ({
      get id() {
        assert.ok(i >= 1500, "only the newest 500 candidates enter the pair loop");
        reads++;
        return `id-${i}`;
      },
      text: `candidate${i}`,
      createdAt: i,
    }));
    // Each unordered pair reads two IDs. No conflict triggers early exit.
    const conflicts = detectConflicts(memories);
    assert.deepEqual(conflicts, []);
    assert.equal(reads, 500 * 499);
  });

  it("stops early at maxConflicts", () => {
    const memories = Array.from({ length: 100 }, (_, i) => ({
      id: `id-${i}`,
      text: `nearly identical shared text ${i}`,
      createdAt: i,
    }));
    const conflicts = detectConflicts(memories, { maxConflicts: 5 });
    assert.strictEqual(conflicts.length, 5);
  });

  it("ignores identical entries as non-conflicts even with limits", () => {
    const memories = [
      { id: "a", text: "same text", summary: "same summary", category: "x", createdAt: 1000 },
      { id: "b", text: "same text", summary: "same summary", category: "x", createdAt: 2000 },
      { id: "c", text: "same text", summary: "different", category: "x", createdAt: 3000 },
    ];
    const conflicts = detectConflicts(memories);
    // a/b are identical → skipped; a/c and b/c differ in summary → conflicts.
    assert.strictEqual(conflicts.length, 2);
    const pairs = conflicts
      .map((c) => c.entries.map((e) => e.id).sort().join("-"))
      .sort();
    assert.deepStrictEqual(pairs, ["a-c", "b-c"]);
  });
});
