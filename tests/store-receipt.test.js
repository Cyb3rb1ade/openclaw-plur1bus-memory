import test from "node:test";
import assert from "node:assert/strict";
import { CRITICAL_TYPES } from "../lib/acl-middleware.js";
import { recordedRow, rowDigest } from "../lib/store-receipt.js";

const ID = "11111111-1111-4111-8111-111111111111", SOURCE = "22222222-2222-4222-8222-222222222222";
const inserted = { id: ID, text: "Approved note", type: "memory", confirmed: false, scope: "workspace", agentId: "main",
  storedBy: "main", workspaceId: "workspace:v1:main", ownerUserId: "", expiresAt: 0n, validFrom: 0n, validUntil: 0n, mergedFrom: "[]" };
const merged = { ...inserted, mergedFrom: JSON.stringify([SOURCE, "valid-time:0:0"]) };
const mergedCritical = { ...merged, type: "person", confirmed: true };

test("one table decides which later states a receipt still proves", () => {
  const classified = [["fakt", 0], ["note", 0], ["note", 1], ...CRITICAL_TYPES.flatMap(type => [[type, 0], [type, 1]])];
  for (const [name, row, merge] of [["insert", inserted, false], ["merge", merged, true], ["named merge", merged, SOURCE]]) {
    const proof = { hash: rowDigest(row), merge };
    assert.equal(recordedRow(row, proof), row, name);
    for (const [type, confirmed] of classified) {
      const now = { ...row, type, confirmed };
      const recorded = recordedRow(now, proof);
      assert.notEqual(recorded, now, name + " " + type);
      assert.deepEqual([recorded.type, recorded.confirmed, recorded.text], ["memory", false, row.text]);
    }
    for (const change of [{ text: "Revised" }, { agentId: "other", storedBy: "other" }, { workspaceId: "workspace:v1:other" },
      { ownerUserId: "someone" }, { scope: "agent-private" }, { sourceUrl: "https://example.org" }, { validUntil: 5n }, { expiresAt: 5n },
      { id: SOURCE }, { type: "session_summary" }, { mergedFrom: "{broken" }, { mergedFrom: "{}" }]) {
      for (const type of ["memory", "person"]) {
        assert.equal(recordedRow({ ...row, type, ...change }, proof), null, name + " " + JSON.stringify(Object.keys(change)));
      }
    }
    assert.equal(recordedRow(null, proof), null);
    assert.equal(recordedRow(row, { merge }), null);
  }
});

test("an insert receipt never proves a merge and the reverse", () => {
  assert.equal(recordedRow(merged, { hash: rowDigest(merged) }), null);
  assert.equal(recordedRow(inserted, { hash: rowDigest(inserted), merge: true }), null);
  assert.equal(recordedRow(merged, { hash: rowDigest(merged), merge: ID }), null);
  assert.equal(recordedRow({ ...inserted, mergedFrom: null }, { hash: rowDigest(inserted) }).id, ID);
});

test("a merge which kept a confirmed critical type cannot change its type", () => {
  const proof = { hash: rowDigest(mergedCritical), merge: SOURCE };
  assert.equal(recordedRow(mergedCritical, proof), mergedCritical);
  assert.equal(recordedRow({ ...mergedCritical, type: "fakt" }, proof), null);
  assert.equal(recordedRow({ ...mergedCritical, confirmed: 0 }, proof), null);
});

test("A5 only a complete lineage and an ordinary memory row are evidence", () => {
  const proof = { hash: rowDigest(merged), merge: true };
  for (const mergedFrom of ["[null]", "[1]", JSON.stringify([SOURCE]), JSON.stringify(["x", "valid-time:0:0"]), '["valid-time:0:0"]', "null"]) {
    assert.equal(recordedRow({ ...merged, mergedFrom }, proof), null, mergedFrom);
    assert.equal(recordedRow({ ...merged, mergedFrom }, { ...proof, merge: SOURCE }), null, mergedFrom);
    assert.equal(recordedRow({ ...merged, type: "person", mergedFrom }, proof), null, mergedFrom);
  }
  const receipt = { hash: rowDigest(inserted) };
  assert.equal(recordedRow({ ...inserted, mergedFrom: "[ ]" }, receipt).id, ID);
  assert.equal(recordedRow({ ...inserted, memoryKind: "wiki" }, receipt), null);
  assert.equal(recordedRow({ ...inserted, memoryKind: "memory" }, receipt).id, ID);
});
