/**
 * tests/engine-reembedding-admin-surface.test.js — contract 1.18.0
 * The 7.27.0 re-embedding actions are on `admin.reembedding` and reach their
 * owners with the caller's arguments; none of them runs at construction.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createEngine } from "../engine/create-engine.js";
import { createStubHost } from "../lib/host-services.js";
import { config, flatEmbedder } from "./helpers/shared-workspace-engine.js";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("admin.reembedding 7.27.0 surface (contract 1.18.0)", () => {
  it("forwards every new action to its owner", async () => {
    const calls = [];
    const rec = (name) => async (...args) => { calls.push([name, args]); return { name }; };
    const internals = {
      embeddings: flatEmbedder(),
      reembeddingDriver: { start: rec("driver.start"), pause: rec("driver.pause"), status: rec("driver.status") },
      reembeddingLifecycle: { cancel: rec("cancel"), discard: rec("discard"), cleanup: rec("cleanup"), reissueToken: rec("reissueToken") },
      reembeddingEstimate: rec("estimate"),
      reembeddingSwitchRuntime: { rollbackSwitch: rec("rollbackSwitch"), planManualRollback: rec("rollback"), switchGeneration: rec("switch") },
      reembeddingNeoSidecar: { scan: rec("neo.scan"), start: rec("neo.start"), pause: rec("neo.pause"), skip: rec("neo.skip"), status: rec("neo.status") },
    };
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("rv-admin-state-") }), config(makeTempDir("rv-admin-db-")), { internals });
    try {
      assert.equal(engine.contract, "1.18.0");
      const r = engine.admin.reembedding;
      const req = { id: "m1" };
      await r.driver.start(req); await r.driver.pause(req); await r.driver.status("m1");
      await r.cancel(req); await r.discard(req); await r.cleanup({ apply: false }); await r.reissueToken(req);
      await r.rollbackSwitch({ id: "m1", acknowledgeLostWrites: true });
      await r.estimate({ probe: false });
      await r.neo.scan(); await r.neo.start(req); await r.neo.pause(req); await r.neo.skip(req); await r.neo.status("m1");
      assert.deepEqual(calls.map(([n]) => n), [
        "driver.start", "driver.pause", "driver.status", "cancel", "discard", "cleanup", "reissueToken",
        "rollbackSwitch", "estimate", "neo.scan", "neo.start", "neo.pause", "neo.skip", "neo.status",
      ]);
      assert.deepEqual(calls[7][1], [{ id: "m1", acknowledgeLostWrites: true }]);
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });

  it("rollbackSwitch rejects without host config mutation", async () => {
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("rv-admin2-state-") }), config(makeTempDir("rv-admin2-db-")), { internals: { embeddings: flatEmbedder(), reembeddingSwitchRuntime: null } });
    try {
      await assert.rejects(() => engine.admin.reembedding.rollbackSwitch({ id: "m1" }));
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });
});
