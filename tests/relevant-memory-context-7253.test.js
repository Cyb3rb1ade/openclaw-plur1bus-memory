// 7.25.3: chronologicalGrouping selects by relevance before ordering by time,
// and relativeFreshness labels only real supersession relations.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatRelevantMemoriesContext,
  CHRONOLOGICAL_ORDER_INSTRUCTION,
  collectRenderedMemoryIds,
} from "../lib/relevant-memory-context.js";

const NOW = Date.parse("2026-06-07T04:15:00.000Z");
const SESSION = "agent:main:dm:1";

function mem(id, day, extra = {}) {
  return {
    id,
    category: "fact",
    source: "memory",
    display: `Fact ${id}: ` + `detail about ${id} `.repeat(25),
    memoryStrength: 1,
    createdAt: Date.parse(`2026-05-${String(day).padStart(2, "0")}T10:00:00.000Z`),
    sessionKey: SESSION,
    ...extra,
  };
}

function ids(block) {
  return [...block.matchAll(/<memory-record\b[^>]*?\sid="([^"]*)"/g)].map((m) => m[1]);
}

describe("7.25.3 chronologicalGrouping under a tight budget", () => {
  // Relevance order: m3, m5 (newest), m1 (oldest), m4, m2.
  const byRelevance = [mem("m3", 10), mem("m5", 20), mem("m1", 2), mem("m4", 15), mem("m2", 5)];
  const opts = { now: NOW, chronologicalGrouping: true };

  it("keeps the most relevant records, not the oldest, and shows survivors oldest to newest", () => {
    const top3 = formatRelevantMemoriesContext(byRelevance.slice(0, 3), opts);
    const budget = top3.length + 120;
    const full = formatRelevantMemoriesContext(byRelevance, opts);
    assert.ok(full.length > budget + 200, "fixture must not fit");
    const block = formatRelevantMemoriesContext(byRelevance, { ...opts, maxTotalChars: budget });
    assert.ok(block.length <= budget);
    assert.deepEqual(ids(block), ["m1", "m3", "m5"]);
  });

  it("with the switch off keeps the old input-order cut", () => {
    const top3 = formatRelevantMemoriesContext(byRelevance.slice(0, 3), { now: NOW });
    const block = formatRelevantMemoriesContext(byRelevance, { now: NOW, maxTotalChars: top3.length + 120 });
    assert.deepEqual(ids(block), ["m3", "m5", "m1"]);
  });

  it("reports the truncation through onTruncate", () => {
    let seen = null;
    const top3 = formatRelevantMemoriesContext(byRelevance.slice(0, 3), opts);
    formatRelevantMemoriesContext(byRelevance, { ...opts, maxTotalChars: top3.length + 120, onTruncate: (v) => { seen = v; } });
    assert.ok(seen && seen.to < seen.from);
  });

  it("does not change a block that fits", () => {
    const block = formatRelevantMemoriesContext(byRelevance, opts);
    assert.deepEqual(ids(block), ["m1", "m2", "m3", "m4", "m5"]);
  });

  it("keeps a protected-by-rank replacement visible after the cut", () => {
    const list = [mem("new", 20), mem("a", 3), mem("b", 4), mem("old", 2, { replacement: { id: "new", createdAt: 1 } })];
    const two = formatRelevantMemoriesContext(list.slice(0, 2), opts);
    const block = formatRelevantMemoriesContext(list, { ...opts, maxTotalChars: two.length + 120 });
    const kept = collectRenderedMemoryIds(block, list);
    assert.ok(kept.has("new") && kept.has("a"));
    assert.ok(!kept.has("old"));
  });
});

describe("7.25.3 chronologicalGrouping keeps primary hits ahead of the semantic lens", () => {
  const primary = [1, 2, 3, 4, 5].map((i) => mem(`m${i}`, i + 1));
  const lens = [1, 2, 3].map((i) => mem(`l${i}`, i + 10));

  it("keeps the same primary hits as with the switch off under a tight budget", () => {
    const budget = formatRelevantMemoriesContext(primary, { now: NOW }).length + 700;
    const off = formatRelevantMemoriesContext(primary, { now: NOW, semanticLensMemories: lens, maxTotalChars: budget });
    const on = formatRelevantMemoriesContext(primary, {
      now: NOW, semanticLensMemories: lens, maxTotalChars: budget, chronologicalGrouping: true });
    const primaryIds = (block) => ids(block).filter((id) => id.startsWith("m")).sort();
    assert.ok(primaryIds(off).length >= 3);
    assert.deepEqual(primaryIds(on), primaryIds(off));
    assert.ok(on.length <= budget);
  });
});

describe("7.25.3 relativeFreshness only for real supersession", () => {
  const opts = { now: NOW, chronologicalGrouping: true, relativeFreshness: true };

  it("two unrelated dated hits in one direct chat get no scope-recency label", () => {
    const block = formatRelevantMemoriesContext([mem("x1", 3), mem("x2", 20)], opts);
    assert.ok(!/<memory-record[^>]*scope-recency=/.test(block));
    assert.ok(!/<memory-record[^>]*superseded-by-later-entry-in-context/.test(block));
  });

  it("a replacement link between rendered records yields superseded and latest labels", () => {
    const block = formatRelevantMemoriesContext(
      [mem("old", 3, { replacement: { id: "new", createdAt: 1 } }), mem("new", 20), mem("other", 10)],
      opts,
    );
    assert.match(block, /id="old"[^>]*scope-recency="superseded-by-later-entry-in-context"/);
    assert.match(block, /id="new"[^>]*scope-recency="latest-in-scope"/);
    assert.ok(!/id="other"[^>]*scope-recency=/.test(block));
  });

  it("a supersededBy pointer to a rendered record counts as a relation", () => {
    const block = formatRelevantMemoriesContext([mem("old", 3, { supersededBy: "new" }), mem("new", 20)], opts);
    assert.match(block, /id="old"[^>]*scope-recency="superseded-by-later-entry-in-context"/);
    assert.match(block, /id="new"[^>]*scope-recency="latest-in-scope"/);
  });

  it("a supersededBy target that is older (contradiction winner) gets no label", () => {
    const block = formatRelevantMemoriesContext(
      [mem("loser", 20, { supersededBy: "winner", status: "superseded-in-context" }), mem("winner", 3)], opts);
    assert.ok(!/<memory-record[^>]*scope-recency=/.test(block));
  });

  it("a relation whose newer record is not rendered gives no label", () => {
    const block = formatRelevantMemoriesContext([mem("old", 3, { supersededBy: "gone" }), mem("other", 20)], opts);
    assert.ok(!/<memory-record[^>]*scope-recency=/.test(block));
  });

  it("the instruction explains the order as presentation only", () => {
    const block = formatRelevantMemoriesContext([mem("x1", 3), mem("x2", 20)], opts);
    assert.ok(block.includes(CHRONOLOGICAL_ORDER_INSTRUCTION));
    assert.ok(!/prefer the latest-in-scope entry/i.test(CHRONOLOGICAL_ORDER_INSTRUCTION));
    assert.match(CHRONOLOGICAL_ORDER_INSTRUCTION, /only for readability|presentation/i);
  });

  it("with both switches off no label is ever rendered", () => {
    const block = formatRelevantMemoriesContext([mem("old", 3, { supersededBy: "new" }), mem("new", 20)], { now: NOW });
    assert.ok(!/<memory-record[^>]*scope-recency=/.test(block));
    assert.ok(!block.includes("CHRONOLOGICAL SCOPE ORDER"));
  });
});
