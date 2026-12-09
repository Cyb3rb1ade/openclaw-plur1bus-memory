import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect } from "@lancedb/lancedb";
import { dedupResults, expandChunkPartsToWholes, isWholeOf, mergeNamespaceRecallResults, projectRecallEntry, uniqueCoveringWhole } from "../lib/recall-pipeline.js";

const messageId = letter => "msg-" + letter.repeat(64);
const firstId = messageId("a");
const secondId = messageId("b");

function row(id, text, sourceMessageId = "", fields = {}) {
  return {
    id, text, sourceMessageId, sourceTurnId: "turn", sourceMessageRole: "user",
    storedBy: "owner", agentId: "owner", origin: "dm", scope: "agent-private",
    sessionKey: "agent:owner:telegram:default:direct:42", status: "active",
    chunkGroupId: "", validFrom: 0, validUntil: 0, ...fields,
  };
}

const part = (id, text, sourceId, fields = {}) => row(id, text, sourceId, { chunkGroupId: "chunk", ...fields });
const hit = raw => ({ entry: projectRecallEntry(raw), score: 0.9 });
const candidates = (...rows) => ({ query: () => ({ where: () => ({ toArray: async () => rows }) }) });
const ids = hits => hits.map(result => result.entry.id);

test("keeps exact source IDs and never substitutes identical words from another message in the same turn", async () => {
  const a = part("a", "identical receipt", firstId);
  const b = part("b", "identical receipt", secondId);
  const aw = row("aw", "First paragraph: identical receipt", firstId);
  const bw = row("bw", "Different paragraph: identical receipt", secondId);
  assert.equal(projectRecallEntry(a).sourceMessageId, firstId);
  assert.equal(projectRecallEntry({ id: "old" }).sourceMessageId, "");
  const corrupt = projectRecallEntry({ ...a, sourceMessageId: "invalid" });
  assert.equal(corrupt.sourceMessageId, "");
  assert.equal(isWholeOf(row("old", a.text), projectRecallEntry(corrupt)), false);
  assert.equal(isWholeOf(bw, a), false);
  assert.equal(isWholeOf(aw, b), false);
  const found = await expandChunkPartsToWholes([hit(a), hit(b)], candidates(bw, aw));
  assert.deepEqual(ids(found), ["aw", "bw"]);
  assert.deepEqual(ids(dedupResults([hit(a), hit(b)], 5, 0.78, { maxPerGroup: 1 })), ["a", "b"]);
});

test("repeated words in shared-origin copies with conflicting source identities do not collapse", () => {
  const shared = { sourceAgentId: "author", sourceMemoryId: "same-parent" };
  const a = hit(row("row-a", "The same words", firstId, shared));
  const b = hit(row("row-b", "The same words", secondId, shared));
  const { memories } = mergeNamespaceRecallResults([
    { namespace: "first", memories: [a] },
    { namespace: "second", memories: [b] },
  ], { maxOut: 5 });
  assert.deepEqual(ids(memories).sort(), ["row-a", "row-b"]);
});

test("finds the exact text block without a turn, keeps chunks when originals are missing or ambiguous", async () => {
  const noTurn = { sourceTurnId: "" };
  const p = part("p", "receipt A", firstId, noTurn);
  const other = row("another", "Text block two", firstId, noTurn);
  const original = row("original", "Text block one: receipt A", firstId, noTurn);
  const ambiguous = row("second", "receipt A on another line", firstId, noTurn);
  assert.equal(isWholeOf(original, p), true);
  assert.equal(isWholeOf(other, p), false);
  for (const [wholes, expected] of [[[other, original], "original"], [[original, ambiguous], "p"], [[other], "p"]]) {
    assert.deepEqual(ids(await expandChunkPartsToWholes([hit(p)], candidates(...wholes))), [expected]);
  }
});

test("refuses incompatible ownership, validity, lifecycle, missing identities and historical revisions", async () => {
  const p = part("p", "receipt", firstId);
  const mismatches = {
    storedBy: "another", agentId: "another", scope: "workspace", sessionKey: "agent:owner:telegram:default:direct:7",
    origin: "group", sourceMessageRole: "assistant", previousVersion: "previous", versionNumber: 2, validFrom: 100,
  };
  for (const [field, value] of Object.entries(mismatches)) {
    assert.equal(isWholeOf(row("wrong", "the receipt", firstId, { [field]: value }), p), false, field);
  }
  assert.equal(isWholeOf(row("mixed", "the receipt"), p), false);
  assert.equal(isWholeOf(row("mixed", "the receipt", firstId), part("old", "receipt", "")), false);
  const expired = row("expired", "the receipt", firstId, { expiresAt: 100 });
  const invalidated = row("invalidated", "the receipt", firstId, { epistemicStatus: "invalidated" });
  const scope = { now: 200, validAt: 200, aclCtx: { agentId: "owner" } };
  assert.deepEqual(ids(await expandChunkPartsToWholes([hit(p)], candidates(expired, invalidated), scope)), ["p"]);
  const gated = await expandChunkPartsToWholes([hit(p)], candidates(row("w", "the receipt", firstId)), {
    ...scope, aclCtx: { agentId: "stranger" },
  });
  assert.deepEqual(ids(gated), ["p"]);
});

test("executes exact and mixed-legacy predicates against pinned read-only Lance snapshots", async t => {
  const dir = await mkdtemp(join(tmpdir(), "plur-recall-source-id-"));
  const db = await connect(dir);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const whole = row("wo", "A: receipt", firstId, { sourceTurnId: "" });
  const legacy = row("old", "legacy anchor");
  const ranked = [hit(part("p", "receipt", firstId, { sourceTurnId: "" })), hit(part("l", "anchor", ""))];
  for (const old of [false, true]) {
    const records = [whole, legacy].map(({ sourceMessageId, ...rest }) => old ? rest : { ...rest, sourceMessageId });
    const table = await db.createTable(old ? "old" : "new", records);
    const version = await table.version();
    await table.checkout(version);
    const predicates = [];
    const tapped = {
      query: () => ({
        where(filter) {
          predicates.push(filter);
          return table.query().where(filter);
        },
      }),
    };
    try {
      const found = await expandChunkPartsToWholes(ranked, tapped, { strictReadErrors: true });
      assert.deepEqual(ids(found), old ? ["p", "old"] : ["wo", "old"]);
      assert.match(predicates[0], /sourceMessageId/);
      assert.equal(predicates.length, old ? 2 : 1);
      if (old) assert.doesNotMatch(predicates[1], /sourceMessageId/);
      assert.equal(await table.version(), version);
      assert.equal((await table.schema()).fields.some(field => field.name === "sourceMessageId"), !old);
    } finally {
      table.close();
    }
  }
});

test("an unrelated read error is propagated to strict callers and never triggers a legacy retry", async () => {
  const failure = new Error("index reader I/O failure while querying sourceMessageId");
  let reads = 0;
  const db = {
    query() {
      reads++;
      return { where: () => ({ toArray: async () => { throw failure; } }) };
    },
  };
  const rows = [hit(part("x", "receipt", firstId)), hit(part("l", "anchor", ""))];
  await assert.rejects(expandChunkPartsToWholes(rows, db, { strictReadErrors: true }), err => err === failure);
  assert.equal(reads, 1);
  assert.equal(await expandChunkPartsToWholes(rows, db), rows);
  assert.equal(reads, 2);
});

test("ranking retains the part when identical summaries make multiple legacy originals equally plausible", () => {
  const summary = "Shared sentence.";
  const rows = [
    part("part", summary, "", { summary }),
    row("left", summary + " First original.", "", { summary }),
    row("right", summary + " Second original.", "", { summary }),
  ];
  for (const ordered of [rows, [...rows].reverse()]) {
    assert.ok(ids(dedupResults(ordered.map(hit), 10)).includes("part"));
  }
});

test("ranking retains similarly worded historical revisions and distinct whole text blocks from one message", () => {
  const text = "The archive receipt was confirmed on Friday.";
  const past = row("past", text, "", { previousVersion: "earlier", versionNumber: 2 });
  assert.deepEqual(ids(dedupResults([hit(row("now", text)), hit(past)], 5)), ["now", "past"]);
  const a = row("a", text + " Confirmed amount 40.", firstId, { summary: text });
  const b = row("b", text + " Confirmed amount 49.", firstId, { summary: text });
  assert.deepEqual(ids(dedupResults([hit(a), hit(b)], 5)), ["a", "b"]);
});

test("transport edits sharing a message ID and repeated phrase remain separate across recorded capture turns", async () => {
  const shared = "Die Abgabefrist ist";
  const old = row("old", shared + " am Dienstag.", firstId, { sourceTurnId: "capture-1", summary: shared });
  const edit = row("edit", shared + " am Freitag.", firstId, { sourceTurnId: "capture-2", summary: shared });
  const earlierPart = part("p1", shared, firstId, { sourceTurnId: "capture-1" });
  const laterPart = part("p2", shared, firstId, { sourceTurnId: "capture-2" });
  const undated = part("p3", shared, firstId, { sourceTurnId: "" });
  const table = candidates(edit, old);
  assert.deepEqual(ids(await expandChunkPartsToWholes([earlierPart, laterPart, undated].map(hit), table)), ["old", "edit", "p3"]);
  assert.deepEqual(ids(dedupResults([old, edit].map(hit), 5)), ["old", "edit"]);
});

const WEIGHT_AT = 1_700_000_100_000;
const weightEvidence = (overrides = {}) => JSON.stringify({
  previousImportance: 0.4,
  previousHalfLifeDays: 30,
  previousEmotionalValence: "joy:0.30",
  previousEmotionalDominant: "joy",
  at: WEIGHT_AT,
  ...overrides,
});
const weightFields = (extra = {}) => ({
  updateSource: "importance-v2",
  updateEvidence: weightEvidence(),
  importanceStatus: "final",
  mergedFrom: "[]",
  createdAt: WEIGHT_AT - 1_000,
  versionNumber: 1,
  ...extra,
});

test("importance-v2 weight updates stay on the source message for covering wholes and dedup", () => {
  const whole = row("whole", "Text block one: receipt A", firstId, weightFields());
  const chunk = part("p", "receipt A", firstId);
  const weightedChunk = part("pw", "receipt A", firstId, weightFields({ createdAt: WEIGHT_AT - 500 }));
  const projectedWhole = projectRecallEntry(whole);
  const projectedChunk = projectRecallEntry(chunk);
  assert.equal(projectedWhole.importanceStatus, "final");
  assert.equal(projectedWhole.mergedFrom, "[]");
  assert.equal(projectedWhole.updateSource, "importance-v2");
  assert.equal(isWholeOf(projectedWhole, projectedChunk), true);
  assert.equal(isWholeOf(projectRecallEntry(row("plain", whole.text, firstId)), projectRecallEntry(weightedChunk)), true);
  assert.equal(uniqueCoveringWhole(projectedChunk, [projectedWhole])?.id, "whole");
  const copy = row("copy", "same words", firstId, weightFields({ createdAt: WEIGHT_AT - 500 }));
  assert.deepEqual(ids(dedupResults([hit(row("orig", "same words", firstId)), hit(copy)], 5)), ["orig"]);
  assert.deepEqual(ids(dedupResults([
    hit(row("left", "same words", firstId, weightFields())),
    hit(row("right", "same words", firstId, weightFields({ updateEvidence: weightEvidence({ previousImportance: 0.2 }) }))),
  ], 5)), ["left"]);
  const forged = row("forged", "same words", firstId, weightFields({ updateEvidence: "changed" }));
  const forgedWhole = row("forged-whole", whole.text, firstId, weightFields({ updateEvidence: "changed" }));
  assert.equal(isWholeOf(projectRecallEntry(forgedWhole), projectedChunk), false);
  assert.deepEqual(ids(dedupResults([hit(row("orig", "same words", firstId)), hit(forged)], 5)), ["orig", "forged"]);
  const corrected = row("corrected", whole.text, firstId, {
    updateSource: "user_correction", updateEvidence: "Revised export configuration.", versionNumber: 2, previousVersion: "orig",
  });
  assert.equal(isWholeOf(projectRecallEntry(corrected), projectedChunk), false);
});
