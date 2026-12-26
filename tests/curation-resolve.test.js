import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNeoStore } from "../lib/neo-arch.js";
import { resolveCurationRecord } from "../lib/curation-resolve.js";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("resolveCurationRecord", () => {
  it("keep promotes a conflict record", () => {
    const dir = makeTempDir("curation-");
    const store = createNeoStore(dir, "default");
    const rec = {
      id: "11111111-1111-4111-8111-111111111111",
      status: "conflict",
      statement: "x",
      category: "workflow_preference",
    };
    store.appendCandidates([rec]);
    const out = resolveCurationRecord(store, rec, "keep", { authorized: true });
    assert.equal(resolveCurationRecord(store, rec, "keep", { authorized: false }).ok, false);
    assert.equal(out.ok, true);
    const newest = store.maintenance.readCandidates(50).filter((row) => row.id === rec.id).at(-1);
    assert.equal(newest.status, "promoted");
    rmSync(dir, { recursive: true, force: true });
  });

  it("N26-2-3 routes BehaviorCard resolutions to behavior-cards.jsonl without polluting memory-candidates.jsonl", () => {
    const dir = makeTempDir("curation-beh-");
    try {
      const store = createNeoStore(dir, "default");
      const beh = {
        id: "22222222-2222-4222-8222-222222222222",
        status: "conflict",
        statement: "Prefer concise summaries",
        category: "communication_style",
      };
      store.appendBehaviorCards([beh]);
      const out = resolveCurationRecord(store, beh, "drop", { authorized: true });
      assert.equal(out.ok, true);
      assert.equal(out.status, "demoted");
      const newestBeh = store.maintenance.readBehaviorCards(50).filter((row) => row.id === beh.id).at(-1);
      assert.equal(newestBeh.status, "demoted");
      assert.equal(store.maintenance.readCandidates(50).filter((row) => row.id === beh.id).length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
