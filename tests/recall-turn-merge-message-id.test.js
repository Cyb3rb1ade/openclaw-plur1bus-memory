import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBackfillRow } from "../scripts/importance-backfill.mjs";
import { isTextPreservingMaintenanceUpdate, mergeTurnParts, sameCaptureTurn, sameMessageBoundary } from "../lib/recall-turn-merge.js";

const MESSAGE = "msg-" + "a".repeat(64);
const SECOND_MESSAGE = "msg-" + "b".repeat(64);

function hit(id, messageId, text = "Same text", extra = {}) {
  return { score: 0.8, entry: {
    id, text, sourceMessageRole: "user", sourceTurnId: "turn", sourceMessageId: messageId,
    sessionKey: "agent:alpha:telegram:direct:19", origin: "dm", agentId: "alpha", createdAt: 10,
    ...extra,
  } };
}

function unchanged(rows) {
  const outcome = mergeTurnParts(rows);
  assert.equal(outcome.merged, 0);
  assert.strictEqual(outcome.results, rows);
}

test("keeps identical human statements from different messages in the same turn independent", () => {
  unchanged([hit("first", MESSAGE), hit("second", SECOND_MESSAGE)]);
});

test("joins blocks of the same captured message, preserving rank, order and provenance", () => {
  const head = hit("late", MESSAGE, "Second sentence.", { createdAt: 20 });
  const first = hit("early", MESSAGE, "First sentence.");
  const { results, merged } = mergeTurnParts([head, first]);
  assert.equal(merged, 1);
  assert.equal(results[0].entry.id, "late");
  assert.equal(results[0].entry.sourceMessageId, MESSAGE);
  assert.equal(results[0].entry.text, "First sentence.\n\nSecond sentence.");
  assert.deepEqual(results[0].entry.mergedTurnPartIds, ["late", "early"]);
  assert.equal(head.entry.text, "Second sentence.");
});

test("keeps an edited Telegram message in a later capture separate from its original", () => {
  const original = hit("original", MESSAGE, "The room is booked for Monday.");
  const edit = hit("edit", MESSAGE, "The room is booked for Friday.", { sourceTurnId: "later", createdAt: 20 });
  const legacy = hit("legacy", undefined, "Unbound sentence.");
  const next = hit("next", SECOND_MESSAGE, "Another message.");
  unchanged([original, legacy, edit, next]);
  assert.equal(sameMessageBoundary(original.entry, edit.entry), false);
});

test("a message ID without a capture turn never joins whole records, even if their text is identical", () => {
  const first = hit("first", MESSAGE);
  for (const turn of ["", undefined, "   "]) {
    const unknown = hit("unknown", MESSAGE, "Same text", { sourceTurnId: turn });
    unchanged([first, unknown]);
    unchanged([unknown, hit("another", MESSAGE, "Same text", { sourceTurnId: turn })]);
  }
});

test("does not treat malformed message metadata as a known message or a legacy turn", () => {
  for (const invalid of [true, 12, "42", " " + MESSAGE, MESSAGE.toUpperCase()]) {
    unchanged([hit("bad", invalid), hit("known", MESSAGE)]);
    unchanged([hit("bad", invalid), hit("legacy", "")]);
    unchanged([hit("bad", invalid), hit("other", invalid)]);
  }
});

test("retains grouping of unbound legacy turn parts with matching provenance", () => {
  const { results, merged } = mergeTurnParts([hit("first", undefined, "Original."), hit("second", "", "More.", { createdAt: 20 })]);
  assert.equal(merged, 1);
  assert.deepEqual(results[0].entry.mergedTurnPartIds, ["first", "second"]);
  unchanged([hit("one", "", "Original.", { sourceTurnId: "" }), hit("two", "", "More.", { sourceTurnId: "" })]);
});

test("preserves chat, role, ownership, group attribution, sensitivity and validity boundaries", () => {
  const changes = [
    { sessionKey: "agent:alpha:telegram:direct:20" }, { sourceMessageRole: "assistant" },
    { origin: "group" }, { agentId: "other" }, { storedBy: "other" }, { ownerUserId: "user:other" },
    { scope: "workspace" }, { workspaceKey: "work" }, { workspaceId: "work" },
    { sourceAgentId: "other" }, { sourceMemoryId: "shared" },
    { replyToId: "earlier" }, { sensitivity: "confidential" }, { epistemicStatus: "disputed" },
    { validFrom: 100n }, { validUntil: 200 }, { expiresAt: 300 },
  ];
  for (const messageId of [MESSAGE, ""]) {
    for (const change of changes) {
      unchanged([hit("one", messageId), hit("two", messageId, "Same text", change)]);
    }
    const one = { origin: "group", speakerId: "x", speakerName: "Ada", threadId: "thread" };
    unchanged([hit("one", messageId, "One.", one), hit("two", messageId, "Two.", { ...one, speakerId: "y" })]);
  }
});

test("keeps distinct real-world windows and revision history even on the same physical message", () => {
  unchanged([hit("a", MESSAGE, "Old state.", { validUntil: 100n }), hit("b", MESSAGE, "New state.", { validFrom: 100 })]);
  for (const revision of [
    { versionNumber: 2 }, { previousVersion: "old" }, { supersededBy: "next" }, { status: "superseded" },
    { updateSource: "user_correction" }, { updateEvidence: "Edited by the author." },
  ]) {
    unchanged([hit("a", MESSAGE, "Original."), hit("b", MESSAGE, "Edited.", revision)]);
  }
  const a = hit("a", MESSAGE, "First.", { validFrom: 50n, validUntil: 0n });
  const b = hit("b", MESSAGE, "Second.", { validFrom: 50, validUntil: 0, createdAt: 20 });
  assert.equal(mergeTurnParts([a, b]).merged, 1);
});

test("a known message ID does not fold chunk groups or dreams into source text", () => {
  for (const extra of [{ chunkGroupId: "chunk" }, { memoryClass: "dream" }]) {
    unchanged([hit("one", MESSAGE, "One."), hit("two", MESSAGE, "Two.", extra)]);
  }
});

test("a projection flagged for an invalid raw ID cannot participate in any source relationship", () => {
  const invalid = hit("bad", "", "Bad binding.", { invalidSourceMessageId: true });
  for (const other of [hit("legacy", ""), hit("bound", MESSAGE), invalid]) {
    unchanged([invalid, other]);
    assert.equal(sameMessageBoundary(invalid.entry, other.entry), false);
    assert.equal(sameMessageBoundary(other.entry, invalid.entry), false);
  }
});

test("a missing capture turn can pass the boundary for a unique covering chunk source", () => {
  const first = hit("one", MESSAGE, "First block.", { updateSource: "auto-capture" });
  const chunk = hit("two", MESSAGE, "Second block.", { chunkGroupId: "g", sourceTurnId: "" });
  assert.equal(sameMessageBoundary(first.entry, chunk.entry), true);
  assert.equal(sameMessageBoundary(first.entry, { ...chunk.entry, sourceMessageId: "" }), false);
  assert.equal(sameMessageBoundary(first.entry, { ...chunk.entry, previousVersion: "previous" }), false);
});

test("capture equality requires two matching nonempty turn IDs", () => {
  const first = { sourceTurnId: "capture-a" };
  assert.equal(sameCaptureTurn(first, { sourceTurnId: "capture-a" }), true);
  for (const sourceTurnId of ["capture-b", "capture-a ", "", " ", null, undefined, 12]) {
    assert.equal(sameCaptureTurn(first, { sourceTurnId }), false);
  }
  assert.equal(sameCaptureTurn({}, {}), false);
});

test("equal or absent capture times never turn retrieval rank into a statement order", () => {
  for (const sourceMessageId of [MESSAGE, ""]) {
    const first = hit("early", sourceMessageId, "Before the move.");
    for (const time of [10, 10n, null, undefined, 0, NaN]) {
      const last = hit("late", sourceMessageId, "After the move.", { createdAt: time });
      for (const rows of [[last, first], [first, last]]) unchanged(rows);
    }
    const tied = hit("tied", sourceMessageId, "Another fact.");
    const later = hit("later", sourceMessageId, "Stored later.", { createdAt: 20 });
    unchanged([later, tied, first]);
  }
});

const AT = 1_700_000_100_000;
const CREATED = AT - 1_000;

function evidence(overrides = {}) {
  return JSON.stringify({
    previousImportance: 0.4,
    previousHalfLifeDays: 30,
    previousEmotionalValence: "joy:0.30,anger:0.10",
    previousEmotionalDominant: "joy",
    at: AT,
    ...overrides,
  });
}

function maintenance(extra = {}) {
  return {
    updateSource: "importance-v2",
    updateEvidence: evidence(),
    importanceStatus: "final",
    origin: "dm",
    createdAt: CREATED,
    versionNumber: 1,
    mergedFrom: "[]",
    status: "active",
    ...extra,
  };
}

test("joins one-sided and two-sided importance-v2 parts of the same original message", () => {
  const early = hit("early", MESSAGE, "First sentence.", maintenance());
  const plain = hit("late", MESSAGE, "Second sentence.", { createdAt: CREATED + 1, updateSource: "auto-capture" });
  assert.equal(sameMessageBoundary(early.entry, plain.entry), true);
  const oneSided = mergeTurnParts([plain, early]);
  assert.equal(oneSided.merged, 1);
  assert.equal(oneSided.results[0].entry.text, "First sentence.\n\nSecond sentence.");
  const other = hit("other", MESSAGE, "Second sentence.", maintenance({
    createdAt: CREATED + 1,
    updateEvidence: evidence({ previousImportance: 0.2, previousHalfLifeDays: null }),
  }));
  assert.notEqual(early.entry.updateEvidence, other.entry.updateEvidence);
  assert.equal(sameMessageBoundary(early.entry, other.entry), true);
  assert.equal(mergeTurnParts([other, early]).merged, 1);
  assert.equal(isTextPreservingMaintenanceUpdate(maintenance({ origin: "group" })), true);
  assert.equal(isTextPreservingMaintenanceUpdate(maintenance({
    updateEvidence: evidence({
      previousImportance: null,
      previousHalfLifeDays: null,
      previousEmotionalValence: "",
      previousEmotionalDominant: null,
    }),
  })), true);
});

test("rejects content revisions and manipulated importance-v2 evidence", () => {
  const original = hit("a", MESSAGE, "Original.");
  const reordered = JSON.stringify({
    at: AT,
    previousImportance: 0.4,
    previousHalfLifeDays: 30,
    previousEmotionalValence: null,
    previousEmotionalDominant: null,
  });
  const bad = [
    maintenance({ updateEvidence: "changed" }),
    maintenance({ updateEvidence: " " + evidence() }),
    maintenance({ updateEvidence: evidence({ extra: true }) }),
    maintenance({ updateEvidence: reordered }),
    maintenance({ updateEvidence: evidence({ previousImportance: "0.5" }) }),
    maintenance({ updateEvidence: evidence({ previousEmotionalValence: "joy:0.30,joy:0.30" }) }),
    maintenance({ updateEvidence: evidence({ previousEmotionalDominant: "unclear" }) }),
    maintenance({ updateEvidence: JSON.stringify({ previousImportance: 0.5, phase: 1 }) }),
    maintenance({ updateEvidence: evidence({ at: CREATED - 1 }) }),
    maintenance({ updateEvidence: evidence({ at: Date.now() + 60_000 }) }),
    maintenance({ versionNumber: 2 }),
    maintenance({ previousVersion: "old" }),
    maintenance({ supersededBy: "next" }),
    maintenance({ mergedFrom: "[\"older\"]" }),
    maintenance({ updateSource: "user_correction", updateEvidence: "Revised export configuration." }),
    maintenance({ updateSource: "correct" }),
    maintenance({ importanceStatus: "pending" }),
    maintenance({ origin: "cron" }),
    maintenance({ status: "archived" }),
  ];
  for (const revision of bad) {
    const row = hit("b", MESSAGE, "Edited.", revision);
    assert.equal(isTextPreservingMaintenanceUpdate(row.entry), false, revision.updateEvidence || revision.updateSource);
    assert.equal(sameMessageBoundary(original.entry, row.entry), false);
    unchanged([original, row]);
  }
});

test("accepts the importance backfill serializer as a text-preserving update", () => {
  const base = {
    id: "x", text: "Hallo", importance: 0.4, halfLifeDays: 30,
    emotionalValence: "joy:0.30", emotionalDominant: "joy",
    origin: "dm", createdAt: CREATED, versionNumber: 1, mergedFrom: "[]",
    sourceMessageId: MESSAGE, sourceTurnId: "turn", sourceMessageRole: "user",
    agentId: "alpha", sessionKey: "agent:alpha:telegram:direct:19",
  };
  const patched = buildBackfillRow(base, {
    ok: true, importance: 0.6, emotion: { emotionalDominant: "trust", emotionalIntensity: 0.2 }, reason: "",
  }, AT);
  assert.equal(isTextPreservingMaintenanceUpdate(patched, AT), true);
  const plain = {
    ...base, id: "y", text: "Zweiter Satz.", createdAt: CREATED + 1,
    updateSource: "auto-capture", updateEvidence: "",
  };
  assert.equal(sameMessageBoundary(patched, plain), true);
  assert.equal(mergeTurnParts([{ entry: plain }, { entry: patched }]).merged, 1);
});

test("when time is ambiguous only an actual covering record can supply the whole text", () => {
  const narrow = hit("part", MESSAGE, "Second step.", { summary: "Second." });
  const whole = hit("whole", MESSAGE, "First step. Second step.", { summary: "Both steps." });
  const { results, merged } = mergeTurnParts([narrow, whole]);
  assert.equal(merged, 1);
  assert.equal(results[0].entry.id, whole.entry.id);
  assert.equal(results[0].entry.text, whole.entry.text);
  assert.equal(results[0].entry.summary, whole.entry.summary);
  unchanged([hit("case", MESSAGE, "SECOND STEP."), whole]);
});
