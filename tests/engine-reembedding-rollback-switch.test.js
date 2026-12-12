/**
 * 7.27.0: full switch and switch-back on real engines with a temp store and a fake OpenClaw config file.
 * The completion probe reads the persisted file; the rollback target is the legacy store (generation null), which the
 * real probe has to open without a generation manifest.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createEngine } from "../engine/create-engine.js";
import { ENGINE_INTERNALS } from "../engine/internals.js";
import { normalizeEmbeddingConfig } from "../lib/providers/config-normalize.js";
import { EMBEDDINGGEMMA2_EMBEDDING_PROFILE } from "../lib/providers/local-model-artifacts.js";
import { createStubHost } from "../lib/host-services.js";
import {
  createOpenClawEmbeddingSelectionMutator,
  createOpenClawEmbeddingSelectionReader,
  embeddingFingerprintFromNormalizedConfig,
} from "../lib/reembedding/runtime-config.js";
import { config, flatEmbedder, freshBaseDbPath, seedAndGetId } from "./helpers/shared-workspace-engine.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const TIMEOUT = { timeout: 180_000 };
const PLUGIN = "memory-lancedb-namespaced";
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

function fakeConfigHost(stateDir, file) {
  const runtime = {
    config: {
      current: () => structuredClone(file.config),
      async mutateConfigFile(options) {
        const draft = structuredClone(file.config);
        const result = await options.mutate(draft, {});
        file.config = draft;
        return { result };
      },
    },
  };
  const workspace = join(stateDir, "workspaces", "ws");
  mkdirSync(workspace, { recursive: true });
  return createStubHost({
    stateDir,
    workspaceDir: async () => workspace,
    runtime,
    capabilities: {
      createEmbeddingSelectionMutator: () => createOpenClawEmbeddingSelectionMutator({ api: { runtime } }),
      readEmbeddingSelectionFromFile: () => createOpenClawEmbeddingSelectionReader({ api: { runtime } }),
    },
  });
}

describe("switch and switch back (7.27.0)", () => {
  it("completes a switch from the file state, then rolls back to the legacy store and proves it", TIMEOUT, async () => {
    const baseDbPath = freshBaseDbPath("rb-");
    const stateDir = makeTempDir("rb-state-");
    const file = { config: { plugins: { entries: { [PLUGIN]: { config: { embedding: { provider: "local-transformers", local: { dimensions: 384 }, requestTimeoutMs: 6000 } } } } } } };
    const open = () => createEngine(fakeConfigHost(stateDir, file), config(baseDbPath), { internals: { embeddings: flatEmbedder(), reembeddingTargetProvider: provider } });

    const first = open();
    let id = "migration-rollback";
    try {
      await seedAndGetId(first, "anna", "ROLLBACK_SENTINEL a fact about the lighthouse keeper", "fact");
      const admin = first.admin.reembedding;
      const planned = await admin.plan({ id, target: target() });
      const token = planned.confirmation.token;
      let record = await admin.apply({ id, token });
      for (let i = 0; i < 20 && record.state === "running"; i += 1) record = await admin.resume({ id, token });
      assert.equal(record.state, "validating");
      assert.equal((await admin.validate({ id })).state, "ready_to_switch");

      assert.equal((await admin.switch({ id, token })).state, "switching");
      const written = file.config.plugins.entries[PLUGIN].config;
      assert.equal(written.reembedding.activeGeneration, record.target.generation);
      assert.equal(written.embedding.requestTimeoutMs, 6000, "the switch merges into the embedding block");

      const recovery = first[ENGINE_INTERNALS].reembeddingSwitchRecovery;
      assert.equal((await recovery.start()).state, "completed");
      await recovery.shutdown();
      assert.equal((await admin.status(id)).state, "completed");

      const switchRuntime = first[ENGINE_INTERNALS].reembeddingSwitchRuntime;
      await assert.rejects(switchRuntime.rollbackSwitch({ id }), { code: "rollback_requires_acknowledgement" });
      const handed = await switchRuntime.rollbackSwitch({ id, acknowledgeLostWrites: true });
      assert.equal(handed.state, "rolling_back");
      assert.equal(file.config.plugins.entries[PLUGIN].config.reembedding, undefined, "legacy source clears the selection");
    } finally {
      await first.close({ budgetMs: 5_000 });
    }

    // The activated source runtime (a fresh engine on the legacy configuration) proves the legacy store and ends rolled_back.
    const second = open();
    try {
      const recovery = second[ENGINE_INTERNALS].reembeddingSwitchRecovery;
      const done = await recovery.start();
      assert.equal(done.state, "rolled_back", JSON.stringify(done.error));
      await recovery.shutdown();
      assert.equal(second.admin.reembedding.status && (await second.admin.reembedding.status(id)).state, "rolled_back");
    } finally {
      await second.close({ budgetMs: 5_000 });
    }
  });
});
