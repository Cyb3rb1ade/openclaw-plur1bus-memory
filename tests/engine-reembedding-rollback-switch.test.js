/**
 * 7.27.0: full switch and switch-back on real engines with a temp store and a fake OpenClaw config file.
 * The completion probe reads the persisted file; the rollback target is the legacy store (generation null), which the
 * real probe has to open without a generation manifest.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { MemoryDB } from "../engine/store/memory-db.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { createEngine } from "../engine/create-engine.js";
import { ENGINE_INTERNALS } from "../engine/internals.js";
import { normalizeEmbeddingConfig } from "../lib/providers/config-normalize.js";
import { EMBEDDINGGEMMA2_EMBEDDING_PROFILE } from "../lib/providers/local-model-artifacts.js";
import { stableDirectoryCapabilitiesSupported } from "../lib/directory-capability.js";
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
const NAMED = {
  ...TIMEOUT,
  skip: !stableDirectoryCapabilitiesSupported() && `fd-backed directory capabilities are unavailable on ${process.platform}`,
};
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

// `file.live` is what `current()` shows when it lags behind the file; `file.broken`: the next write lands but fails after it, then the file is unreadable.
function fakeConfigHost(stateDir, file) {
  const runtime = {
    config: {
      current: () => structuredClone(file.live ?? file.config),
      async mutateConfigFile(options) {
        if (file.unreadable) throw new Error("config file unreadable");
        const draft = structuredClone(file.config);
        const result = await options.mutate(draft, {});
        file.config = draft;
        if (file.broken) {
          file.unreadable = true;
          throw new Error("post-commit failure");
        }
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
  it("reopens the generation when baseDbPath ends with the writer namespace", NAMED, async () => {
    const baseDbPath = freshBaseDbPath("rb-leaf-");
    const stateDir = makeTempDir("rb-leaf-state-");
    const initial = { ...config(baseDbPath), namespaces: { activeWriteNamespace: "lancedb-namespaced" } };
    const file = { config: { plugins: { entries: { [PLUGIN]: { config: initial } } } } };
    const open = () => createEngine(fakeConfigHost(stateDir, file), file.config.plugins.entries[PLUGIN].config, {
      internals: { embeddings: flatEmbedder(), reembeddingTargetProvider: provider },
    });
    const first = open();
    let memoryId;
    try {
      memoryId = await seedAndGetId(first, "anna", "LEAF_RESTART a fact about the lighthouse keeper", "fact");
      const admin = first.admin.reembedding;
      const id = "migration-leaf";
      const token = (await admin.plan({ id, target: target() })).confirmation.token;
      let record = await admin.apply({ id, token });
      while (record.state === "running") record = await admin.resume({ id, token });
      await admin.validate({ id });
      await admin.switch({ id, token });
    } finally { await first.close(); }
    const second = open();
    try {
      assert.equal((await second[ENGINE_INTERNALS].reembeddingSwitchRecovery.start()).state, "completed");
      await second[ENGINE_INTERNALS].pool.withWriteDb("anna", async db => {
        assert.ok(await db.getById(memoryId));
      });
    } finally { await second.close(); }
  });

  it("rejects a migration before copying only the writer of multiple readers", NAMED, async () => {
    const baseDbPath = freshBaseDbPath("rb-two-");
    const initial = { ...config(baseDbPath), namespaces: { activeWriteNamespace: "a", activeRecallNamespaces: ["a", "b"] } };
    const file = { config: { plugins: { entries: { [PLUGIN]: { config: initial } } } } };
    const engine = createEngine(fakeConfigHost(makeTempDir("rb-two-state-"), file), initial, {
      internals: { embeddings: flatEmbedder(), reembeddingTargetProvider: provider },
    });
    try {
      await assert.rejects(engine.admin.reembedding.plan({ id: "multi", target: target() }), { code: "reembedding_multiple_namespaces" });
    } finally { await engine.close(); }
  });

  it("completes a switch from the file state, then rolls back to the legacy store and proves it", TIMEOUT, async () => {
    const baseDbPath = freshBaseDbPath("rb-");
    const stateDir = makeTempDir("rb-state-");
    const file = { config: { plugins: { entries: { [PLUGIN]: { config: { embedding: { provider: "local-transformers", local: { dimensions: 384 }, requestTimeoutMs: 6000 } } } } } } };
    const open = () => createEngine(fakeConfigHost(stateDir, file), config(baseDbPath), { internals: { embeddings: flatEmbedder(), reembeddingTargetProvider: provider } });

    const first = open();
    let id = "migration-rollback", memoryId;
    try {
      memoryId = await seedAndGetId(first, "anna", "ROLLBACK_SENTINEL a fact about the lighthouse keeper", "fact");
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

      // A write lost by the acknowledged rollback must not replay on the
      // source, even if its counter still equals the expected prior value.
      const journal = first[ENGINE_INTERNALS].privateRetrievalStore("anna");
      const db = new MemoryDB(join(baseDbPath, "generations", record.target.generation, "anna"), target().fingerprint.dimensions);
      try {
        await db.init();
        assert.ok(await db.getById(memoryId));
        journal.appendRetrievalLedger([{ agentId: "anna", timestamp: 100, selectedIds: [memoryId] }]);
        let saves = 0;
        await assert.rejects(processRetrievalLedger(db, { ...journal, updateRunState(fn) {
          if (++saves === 2) throw new Error("lost checkpoint");
          return journal.updateRunState(fn);
        } }, { agentId: "anna" }), /lost checkpoint/);
        assert.equal(Number((await db.getById(memoryId)).retrievalCount), 1);
      } finally { await db.shutdown(); }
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
      const journal = second[ENGINE_INTERNALS].privateRetrievalStore("anna");
      await second[ENGINE_INTERNALS].pool.withWriteDb("anna", async db => {
        assert.equal((await processRetrievalLedger(db, journal, { agentId: "anna" })).failed, 1);
        assert.equal(Number((await db.getById(memoryId)).retrievalCount), 0);
      });
      assert.equal(second.admin.reembedding.status && (await second.admin.reembedding.status(id)).state, "rolled_back");
    } finally {
      await second.close({ budgetMs: 5_000 });
    }
  });

  it("N56-C-4: a rollback write that landed but failed stays open while the file is unreadable, whatever the lagging live config says", TIMEOUT, async () => {
    const baseDbPath = freshBaseDbPath("rb-post-");
    const file = { config: { plugins: { entries: { [PLUGIN]: { config: { embedding: { provider: "local-transformers", local: { dimensions: 384 } } } } } } } };
    const engine = createEngine(fakeConfigHost(makeTempDir("rb-post-state-"), file), config(baseDbPath), { internals: { embeddings: flatEmbedder(), reembeddingTargetProvider: provider } });
    try {
      await seedAndGetId(engine, "anna", "a fact about the lighthouse keeper", "fact");
      const admin = engine.admin.reembedding;
      const id = "migration-post-commit";
      const token = (await admin.plan({ id, target: target() })).confirmation.token;
      let record = await admin.apply({ id, token });
      for (let i = 0; i < 20 && record.state === "running"; i += 1) record = await admin.resume({ id, token });
      await admin.validate({ id });
      await admin.switch({ id, token });
      assert.equal((await engine[ENGINE_INTERNALS].reembeddingSwitchRecovery.start()).state, "completed");
      file.live = structuredClone(file.config);
      file.broken = true;
      await assert.rejects(engine[ENGINE_INTERNALS].reembeddingSwitchRuntime.rollbackSwitch({ id, acknowledgeLostWrites: true }), /post-commit failure/);
      assert.equal(file.config.plugins.entries[PLUGIN].config.reembedding, undefined, "the file names the source");
      const left = await admin.status(id);
      assert.deepEqual([left.state, left.error?.code], ["rolling_back", "rollback_config_mutation_failed"]);
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });
});
