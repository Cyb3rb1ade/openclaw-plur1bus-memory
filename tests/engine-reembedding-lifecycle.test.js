/**
 * 7.27.0: the lifecycle controller (engine internals: cancel / discard / cleanup / reissueToken) on a real engine with a temp store.
 * Everything is an explicit call; without one the engine behaves as in 7.26.1.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { createEngine } from "../engine/create-engine.js";
import { ENGINE_INTERNALS } from "../engine/internals.js";
import { normalizeEmbeddingConfig } from "../lib/providers/config-normalize.js";
import { EMBEDDINGGEMMA2_EMBEDDING_PROFILE } from "../lib/providers/local-model-artifacts.js";
import { embeddingFingerprintFromNormalizedConfig } from "../lib/reembedding/runtime-config.js";
import { config, flatEmbedder, freshBaseDbPath, seedAndGetId, twoWorkspaceHost } from "./helpers/shared-workspace-engine.js";
import { prepareEngineSharedBase } from "./helpers/win32-shared-owner.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const TIMEOUT = { timeout: 120_000 };
const target = () => ({
  fingerprint: embeddingFingerprintFromNormalizedConfig(normalizeEmbeddingConfig({
    provider: "local-transformers",
    local: { model: EMBEDDINGGEMMA2_EMBEDDING_PROFILE.model },
  })),
});
const provider = ({ fingerprint }) => {
  const vector = () => Array.from({ length: fingerprint.dimensions }, (_, i) => (i === 0 ? 1 : 0));
  return { embed: async () => vector(), embedQuery: async () => vector(), embedPassage: async () => vector(), embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} };
};

describe("reembedding lifecycle on an engine (7.27.0)", () => {
  it("cancels, audits and discards a copied generation and can re-issue a token", TIMEOUT, async () => {
    const baseDbPath = freshBaseDbPath("rl-");
    const { host } = twoWorkspaceHost(makeTempDir("rl-state-"));
    const engine = prepareEngineSharedBase(createEngine(host, config(baseDbPath), { internals: { embeddings: flatEmbedder(), reembeddingTargetProvider: provider } }));
    try {
      await seedAndGetId(engine, "anna", "LIFECYCLE_SENTINEL a fact about the lighthouse keeper", "fact");
      const admin = engine.admin.reembedding;
      // Adapter-only seam (engine internals): the public contract is unchanged by 7.27.0.
      const lifecycle = engine[ENGINE_INTERNALS].reembeddingLifecycle;
      const planned = await admin.plan({ id: "migration-lifecycle", target: target() });
      const reissued = await lifecycle.reissueToken({ id: "migration-lifecycle" });
      assert.notEqual(reissued.token, planned.confirmation.token);
      let record = await admin.apply({ id: "migration-lifecycle", token: reissued.token });
      for (let i = 0; i < 20 && record.state === "running"; i += 1) record = await admin.resume({ id: "migration-lifecycle", token: reissued.token });
      assert.equal(record.state, "validating");
      const generationsDir = join(baseDbPath, "generations");
      assert.equal(readdirSync(generationsDir).length, 1);

      await assert.rejects(lifecycle.discard({ id: "migration-lifecycle" }), { code: "discard_not_allowed" });
      const dry = await lifecycle.cleanup({});
      assert.equal(dry.dryRun, true);
      assert.deepStrictEqual(dry.removed, []);

      const cancelled = await lifecycle.cancel({ id: "migration-lifecycle" });
      assert.equal(cancelled.state, "cancelled");
      const discarded = await lifecycle.discard({ id: "migration-lifecycle" });
      assert.equal(discarded.removed, true);
      assert.equal(readdirSync(generationsDir).length, 0);
      assert.equal(existsSync(join(baseDbPath, ".adaptive-learning", "destructive-ops.jsonl")), true);
      assert.equal((await admin.status("migration-lifecycle")).state, "cancelled");
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });
});
