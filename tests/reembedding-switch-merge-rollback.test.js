import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createMigrationConfirmation } from "../lib/reembedding/confirmation.js";
import { embeddingFingerprintId, normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { normalizeEmbeddingConfig } from "../lib/providers/config-normalize.js";
import {
  E5_EMBEDDING_PROFILE,
  EMBEDDINGGEMMA2_EMBEDDING_PROFILE,
  JINA_EMBEDDING_PROFILE,
  JINA_V5_NANO_EMBEDDING_PROFILE,
} from "../lib/providers/local-model-artifacts.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import {
  createOpenClawEmbeddingSelectionMutator,
  createOpenClawEmbeddingSelectionReader,
  embeddingFingerprintFromNormalizedConfig,
  mergeEmbeddingSelection,
} from "../lib/reembedding/runtime-config.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { createReembeddingSwitchRecovery, createReembeddingSwitchRuntime } from "../lib/reembedding/switch-runtime.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const PLUGIN = "memory-lancedb-namespaced";
const sourceFingerprint = normalizeEmbeddingFingerprint({ provider: "openai", model: "source", dimensions: 3 }, []);
const targetFingerprint = normalizeEmbeddingFingerprint({ provider: "openai", model: "target", dimensions: 4 }, []);
const planDigest = `sha256:${"a".repeat(64)}`;
const secretRef = { source: "env", provider: "default", id: "OPENAI_API_KEY" };

/** A fake OpenClaw config file API: the file is `file.config`; runtime.config.current() lags behind on purpose. */
function fakeHost(initial) {
  const file = { config: structuredClone(initial) };
  const calls = [];
  const live = { config: structuredClone(initial) };
  const api = {
    runtime: {
      config: {
        current: () => live.config,
        async mutateConfigFile(options) {
          calls.push(options);
          const draft = structuredClone(file.config);
          const result = await options.mutate(draft, { previousHash: "h" });
          file.config = draft; // only reached when mutate does not throw
          return { result };
        },
      },
    },
  };
  return { api, file, calls, live };
}

const pluginConfig = (embedding, extra = {}) => ({ plugins: { entries: { [PLUGIN]: { config: { embedding, ...extra } } } } });

async function completedRecord(store, { sourceMode = "legacy", stopAt = "completed" } = {}) {
  const confirmation = createMigrationConfirmation({ planDigest, expiresAt: 10_000, randomBytes: () => Buffer.alloc(32, 5) });
  let record = await store.create({
    id: "migration-0001",
    state: "planned",
    planDigest,
    confirmation: confirmation.persisted,
    source: {
      generation: "generation-source",
      selection: sourceMode === "legacy" ? { mode: "legacy" } : { mode: "generation", generation: "generation-source" },
      fingerprint: sourceFingerprint,
      fingerprintId: `embedding:v1:sha256:${"1".repeat(64)}`,
      secretRef,
      tables: [],
      configRevision: "config-a",
    },
    target: { generation: "generation-target", fingerprint: targetFingerprint, fingerprintId: `embedding:v1:sha256:${"2".repeat(64)}` },
    cursor: { tableIndex: 0, offset: 0, completedRows: 0, providerCalls: 0, bytes: 0 },
    receipts: { validation: { semanticRecall: true } },
  });
  for (const [from, to] of [["planned", "confirmed"], ["confirmed", "running"], ["running", "validating"], ["validating", "ready_to_switch"], ["ready_to_switch", "switching"], ["switching", "completed"]]) {
    if (from === stopAt) break;
    record = await store.transition(record.id, from, to, { expectedRevision: record.revision });
  }
  return { record, token: confirmation.token };
}

describe("embedding selection merge (7.27.0)", () => {
  it("keeps the operator's other options and drops the old vector-space keys", () => {
    const current = {
      provider: "openai", model: "old", dimensions: 3, baseUrl: "https://old.example/v1",
      apiKey: { source: "env", provider: "default", id: "OLD_KEY" },
      requestTimeoutMs: 9000, encodingFormat: "float", cleanText: true, rrfK: 40,
      routes: { text: { provider: "openai" } }, fallback: { provider: "local-transformers" },
      local: { cacheDir: "/models", maxBatchSize: 4, maxTokens: 256, model: "stale", dimensions: 9 },
    };
    const merged = mergeEmbeddingSelection({ fingerprint: targetFingerprint, secretRef }, current);
    assert.equal(merged.model, "target");
    assert.equal(merged.dimensions, 4);
    assert.deepStrictEqual(merged.apiKey, secretRef);
    assert.equal(Object.hasOwn(merged, "baseUrl"), false, "the old endpoint belongs to the old vector space");
    for (const key of ["requestTimeoutMs", "encodingFormat", "cleanText", "rrfK", "routes", "fallback"]) {
      assert.deepStrictEqual(merged[key], current[key], key);
    }
    assert.deepStrictEqual(merged.local, { cacheDir: "/models", maxBatchSize: 4, maxTokens: 256 });
  });

  it("goes from remote to local and back without losing options", () => {
    const local = normalizeEmbeddingFingerprint({ provider: "local-transformers", model: "m", revision: "r", dimensions: 3 }, []);
    const toLocal = mergeEmbeddingSelection({ fingerprint: local }, { provider: "openai", model: "x", dimensions: 1536, requestTimeoutMs: 5000, apiKey: secretRef });
    assert.equal(toLocal.provider, "local-transformers");
    assert.equal(toLocal.requestTimeoutMs, 5000);
    assert.equal(Object.hasOwn(toLocal, "apiKey"), false);
    assert.equal(toLocal.local.model, "m");
    const back = mergeEmbeddingSelection({ fingerprint: sourceFingerprint, secretRef }, toLocal);
    assert.equal(back.provider, "openai");
    assert.equal(back.requestTimeoutMs, 5000);
    assert.equal(back.local, undefined);
  });

  it("writes the merged block through the mutator and keeps afterWrite auto", async () => {
    const host = fakeHost(pluginConfig({ provider: "openai", model: "source", dimensions: 3, requestTimeoutMs: 7000, cleanText: false }));
    const mutate = createOpenClawEmbeddingSelectionMutator({ api: host.api });
    await mutate({ generation: "generation-target", fingerprintId: `embedding:v1:sha256:${"2".repeat(64)}`, fingerprint: targetFingerprint, secretRef });
    const written = host.file.config.plugins.entries[PLUGIN].config;
    assert.equal(written.embedding.model, "target");
    assert.equal(written.embedding.requestTimeoutMs, 7000);
    assert.equal(written.embedding.cleanText, false);
    assert.equal(written.reembedding.activeGeneration, "generation-target");
    // The embedder is built at engine construction: the replacement registry (mode auto) rebuilds it without a process restart.
    assert.deepStrictEqual(host.calls[0].afterWrite, { mode: "auto" });
  });
});

describe("persisted-selection reader (7.27.0)", () => {
  it("reads the file state without writing and without runtime.config.current()", async () => {
    const host = fakeHost(pluginConfig({ provider: "openai" }, { reembedding: { activeGeneration: "generation-file" } }));
    host.live.config = pluginConfig({ provider: "openai" }, { reembedding: { activeGeneration: "generation-stale" } });
    const read = createOpenClawEmbeddingSelectionReader({ api: host.api });
    assert.deepStrictEqual(await read(), { generation: "generation-file" });
    assert.equal(host.file.config.plugins.entries[PLUGIN].config.reembedding.activeGeneration, "generation-file");
    assert.deepStrictEqual(host.calls[0].afterWrite.mode, "none");
    const legacy = fakeHost(pluginConfig({ provider: "openai" }));
    assert.deepStrictEqual(await createOpenClawEmbeddingSelectionReader({ api: legacy.api })(), { generation: null });
  });

  it("resolves undefined when the host never runs the callback and null without the capability", async () => {
    const api = { runtime: { config: { mutateConfigFile: async () => ({}) } } };
    assert.equal(await createOpenClawEmbeddingSelectionReader({ api })(), undefined);
    assert.equal(createOpenClawEmbeddingSelectionReader({ api: {} }), null);
  });

  it("propagates a real host failure", async () => {
    const api = { runtime: { config: { mutateConfigFile: async () => { throw new Error("host down"); } } } };
    await assert.rejects(createOpenClawEmbeddingSelectionReader({ api })(), /host down/);
  });
});

describe("switching back to the previous generation (7.27.0)", () => {
  let stateRoot;
  let stateStore;
  let gateEvents;
  const gate = { enter: async ({ reason }) => gateEvents.push(`enter:${reason}`), exit: async ({ reason }) => gateEvents.push(`exit:${reason}`) };
  beforeEach(() => {
    stateRoot = makeTempDir("plur1bus-rollback-switch-");
    stateStore = createMigrationStateStore({ stateRoot, now: () => 1_000 });
    gateEvents = [];
  });
  afterEach(() => {});

  const runtimeFor = ({ mutations, active = "generation-target", exists = true } = {}) => createReembeddingSwitchRuntime({
    stateStore,
    maintenanceGate: gate,
    mutateSelection: async (selection) => mutations.push(selection.generation),
    readActiveSelection: () => ({ generation: active }),
    generationExists: async () => exists,
    now: () => 1_000,
  });
  const recoveryFor = ({ mutations, active, probe }) => createReembeddingSwitchRecovery({
    stateStore,
    readActiveSelection: async () => ({ generation: active }),
    mutateSelection: async (selection) => mutations.push(selection.generation),
    probeRuntime: probe || (async () => ({ readiness: true, store: true, recall: true })),
  });

  it("requires a completed migration and an explicit acknowledgement", async () => {
    await completedRecord(stateStore);
    const mutations = [];
    const runtime = runtimeFor({ mutations });
    await assert.rejects(runtime.rollbackSwitch({ id: "migration-0001" }), { code: "rollback_requires_acknowledgement" });
    await assert.rejects(runtime.rollbackSwitch({ id: "missing", acknowledgeLostWrites: true }), { code: "migration_not_found" });
    assert.deepStrictEqual(mutations, []);
    assert.equal(stateStore.get("migration-0001").state, "completed");
  });

  it("refuses when the target is no longer active or the old generation is gone", async () => {
    await completedRecord(stateStore, { sourceMode: "generation" });
    const mutations = [];
    await assert.rejects(runtimeFor({ mutations, active: "generation-newer" }).rollbackSwitch({ id: "migration-0001", acknowledgeLostWrites: true }), { code: "rollback_target_not_active" });
    await assert.rejects(runtimeFor({ mutations, exists: false }).rollbackSwitch({ id: "migration-0001", acknowledgeLostWrites: true }), { code: "rollback_generation_missing" });
    assert.deepStrictEqual(mutations, []);
    assert.equal(stateStore.get("migration-0001").state, "completed");
  });

  it("selects the source under the gate, then the activated runtime proves it and ends rolled_back", async () => {
    await completedRecord(stateStore);
    const mutations = [];
    const handed = await runtimeFor({ mutations }).rollbackSwitch({ id: "migration-0001", acknowledgeLostWrites: true });
    assert.equal(handed.state, "rolling_back");
    assert.deepStrictEqual(mutations, [null], "legacy source means no generation");
    assert.deepStrictEqual(gateEvents, ["enter:reembedding_rollback", "exit:reembedding_rollback"]);

    const probes = [];
    const recovery = recoveryFor({ mutations, active: null, probe: async (input) => { probes.push(input); return { readiness: true, store: true, recall: true }; } });
    const done = await recovery.start();
    assert.equal(done.state, "rolled_back");
    assert.equal(probes[0].expectedGeneration, null);
    assert.equal(done.receipts.rollbackSwitch.recall, true);
    await recovery.shutdown();
  });

  it("restores the target when the source probe fails, and ends completed with the reason", async () => {
    await completedRecord(stateStore);
    const mutations = [];
    await runtimeFor({ mutations }).rollbackSwitch({ id: "migration-0001", acknowledgeLostWrites: true });
    const failing = recoveryFor({ mutations, active: null, probe: async () => { throw new Error("source probe failed"); } });
    const pending = await failing.start();
    assert.equal(pending.state, "rolling_back");
    assert.equal(pending.error.code, "rollback_probe_failed_pending_restore");
    assert.deepStrictEqual(mutations, [null, "generation-target"]);
    await failing.shutdown();

    const restored = recoveryFor({ mutations, active: "generation-target" });
    const done = await restored.start();
    assert.equal(done.state, "completed");
    assert.deepStrictEqual(done.error, { code: "rollback_probe_failed", rollbackRestored: true });
    await restored.shutdown();
  });

  it("keeps the target when the config write fails or never took effect", async () => {
    await completedRecord(stateStore);
    const broken = createReembeddingSwitchRuntime({
      stateStore, maintenanceGate: gate, now: () => 1_000,
      mutateSelection: async () => { throw new Error("write failed"); },
      readActiveSelection: async () => ({ generation: "generation-target" }),
    });
    await assert.rejects(broken.rollbackSwitch({ id: "migration-0001", acknowledgeLostWrites: true }), /write failed/);
    const record = stateStore.get("migration-0001");
    assert.equal(record.state, "completed");
    assert.deepStrictEqual(record.error, { code: "rollback_config_mutation_failed", rollbackRestored: true });
    assert.equal(gateEvents.at(-1), "exit:reembedding_rollback");

    // A write that returned but was not activated: recovery sees the target still active.
    const mutations = [];
    await runtimeFor({ mutations }).rollbackSwitch({ id: "migration-0001", acknowledgeLostWrites: true });
    const recovery = recoveryFor({ mutations, active: "generation-target", probe: async () => assert.fail("no probe for a rollback that never happened") });
    const done = await recovery.start();
    assert.equal(done.state, "completed");
    assert.equal(done.error.code, "rollback_not_activated");
    await recovery.shutdown();
  });

  for (const [name, after] of [
    ["already names the source", () => ({ generation: null })],
    ["cannot be read", () => { throw new Error("config unreadable"); }],
    ["names a third generation", () => ({ generation: "generation-other" })],
  ]) {
    it(`N56-C-4: a rollback write that fails while the config ${name} is not reported as completed; the next start decides`, async () => {
      await completedRecord(stateStore);
      let written = false;
      const runtime = createReembeddingSwitchRuntime({
        stateStore, maintenanceGate: gate, now: () => 1_000,
        mutateSelection: async () => { written = true; throw new Error("post-commit failure"); },
        readActiveSelection: async () => (written ? after() : { generation: "generation-target" }),
      });
      await assert.rejects(runtime.rollbackSwitch({ id: "migration-0001", acknowledgeLostWrites: true }), /post-commit failure/);
      const record = stateStore.get("migration-0001");
      assert.equal(record.state, "rolling_back");
      assert.deepStrictEqual(record.error, { code: "rollback_config_mutation_failed", rollbackRestored: false });

      const recovery = recoveryFor({ mutations: [], active: null });
      assert.equal((await recovery.start()).state, "rolled_back");
      await recovery.shutdown();
    });
  }
});

describe("recovery reads the persisted selection (7.27.0)", () => {
  it("completes a switch from the config file even while runtime.config.current() still shows the old selection", async () => {
    const stateRoot = makeTempDir("plur1bus-recovery-file-");
    const stateStore = createMigrationStateStore({ stateRoot, now: () => 1_000 });
    const { token } = await completedRecord(stateStore, { stopAt: "ready_to_switch" });
    const host = fakeHost(pluginConfig({ provider: "openai", model: "source", dimensions: 3, requestTimeoutMs: 4000 }));
    const mutateSelection = createOpenClawEmbeddingSelectionMutator({ api: host.api });
    const runtime = createReembeddingSwitchRuntime({
      stateStore, maintenanceGate: { enter: async () => {}, exit: async () => {} }, mutateSelection, now: () => 1_000,
    });
    assert.equal((await runtime.switchGeneration({ id: "migration-0001", token })).state, "switching");
    const readFile = createOpenClawEmbeddingSelectionReader({ api: host.api });
    // The live snapshot has not caught up; the file has.
    assert.equal(host.live.config.plugins.entries[PLUGIN].config.reembedding, undefined);
    const recovery = createReembeddingSwitchRecovery({
      stateStore,
      readActiveSelection: readFile,
      mutateSelection,
      probeRuntime: async () => ({ readiness: true, store: true, recall: true }),
    });
    assert.equal((await recovery.start()).state, "completed");
    await recovery.shutdown();
    const config = host.file.config.plugins.entries[PLUGIN].config;
    assert.equal(config.embedding.requestTimeoutMs, 4000);
    assert.equal(config.embedding.model, "target");
  });

  it("returns to the source when the completion probe fails", async () => {
    const stateRoot = makeTempDir("plur1bus-recovery-file-fail-");
    const stateStore = createMigrationStateStore({ stateRoot, now: () => 1_000 });
    const { token } = await completedRecord(stateStore, { stopAt: "ready_to_switch" });
    const host = fakeHost(pluginConfig({ provider: "openai", model: "source", dimensions: 3, cleanText: true }));
    const mutateSelection = createOpenClawEmbeddingSelectionMutator({ api: host.api });
    const runtime = createReembeddingSwitchRuntime({ stateStore, maintenanceGate: { enter: async () => {}, exit: async () => {} }, mutateSelection, now: () => 1_000 });
    await runtime.switchGeneration({ id: "migration-0001", token });
    const readFile = createOpenClawEmbeddingSelectionReader({ api: host.api });
    const recovery = createReembeddingSwitchRecovery({
      stateStore, readActiveSelection: readFile, mutateSelection,
      probeRuntime: async () => { throw new Error("recall failed"); },
    });
    const pending = await recovery.start();
    assert.equal(pending.error.code, "switch_probe_failed_pending_rollback");
    const config = host.file.config.plugins.entries[PLUGIN].config;
    assert.equal(config.embedding.model, "source");
    assert.equal(config.embedding.cleanText, true);
    assert.equal(config.reembedding, undefined, "legacy source clears the generation selection");
    await recovery.shutdown();
  });
});

describe("merged embedding block reproduces the selection's fingerprint (7.27.0)", () => {
  const profiles = [E5_EMBEDDING_PROFILE, JINA_EMBEDDING_PROFILE, JINA_V5_NANO_EMBEDDING_PROFILE, EMBEDDINGGEMMA2_EMBEDDING_PROFILE];
  const dirty = () => ({
    provider: "openai", model: "old-remote", dimensions: 1536, baseUrl: "https://old.example/v1", revision: "stale", dtype: "fp32",
    apiKey: secretRef, requestTimeoutMs: 8000, encodingFormat: "float", cleanText: true,
    local: { model: "stale/model", revision: "stale", dtype: "q4", maxTokens: 77, queryPrefix: "x", passagePrefix: "y", maxBatchSize: 2, cacheDir: "/tmp/models" },
  });
  const fingerprintOf = (embedding) => embeddingFingerprintFromNormalizedConfig(normalizeEmbeddingConfig(embedding));

  for (const profile of profiles) {
    it(`local ${profile.model} on a dirty remote block`, () => {
      const fingerprint = fingerprintOf({ provider: "local-transformers", local: { model: profile.model } });
      const merged = mergeEmbeddingSelection({ fingerprint }, dirty());
      assert.equal(embeddingFingerprintId(fingerprintOf(merged)), embeddingFingerprintId(fingerprint));
      assert.equal(merged.requestTimeoutMs, 8000);
      assert.equal(merged.local.cacheDir, "/tmp/models");
    });
  }

  it("N57-C-3: a batch size set for EmbeddingGemma 2 keeps no other local model from starting and is there again after the way back", () => {
    const gemma = { provider: "local-transformers", local: { model: EMBEDDINGGEMMA2_EMBEDDING_PROFILE.model, dtype: "q4", maxTokens: 256, maxBatchSize: 4, cacheDir: "/tmp/models" } };
    const start = (embedding) => new LocalTransformersEmbeddingProvider(normalizeEmbeddingConfig(embedding).local);
    for (const { model } of profiles.filter((profile) => profile !== EMBEDDINGGEMMA2_EMBEDDING_PROFILE)) {
      const switched = mergeEmbeddingSelection({ fingerprint: fingerprintOf({ provider: "local-transformers", local: { model } }) }, gemma);
      assert.deepEqual([switched.local.dtype, switched.local.maxTokens], [undefined, undefined], "dtype and token cap belong to the old space");
      assert.deepEqual([start(switched).model, start(switched).maxBatchSize], [model, undefined]);
      const back = mergeEmbeddingSelection({ fingerprint: fingerprintOf(gemma) }, switched);
      assert.deepEqual([start(back).profile.dtype, start(back).maxTokens, start(back).maxBatchSize], ["q4", 256, 4]);
    }
  });

  it("local target with an explicit token cap keeps it", () => {
    const fingerprint = fingerprintOf({ provider: "local-transformers", local: { model: E5_EMBEDDING_PROFILE.model, maxTokens: 256 } });
    const merged = mergeEmbeddingSelection({ fingerprint }, dirty());
    assert.equal(merged.local.maxTokens, 256);
    assert.equal(embeddingFingerprintId(fingerprintOf(merged)), embeddingFingerprintId(fingerprint));
  });

  it("remote target (with and without optional fingerprint keys) on a dirty local block", () => {
    const current = { provider: "local-transformers", dimensions: 384, local: { model: E5_EMBEDDING_PROFILE.model, maxTokens: 99, cacheDir: "/tmp/models" }, requestTimeoutMs: 3000, revision: "stale", baseUrl: "https://stale.example" };
    for (const target of [
      { provider: "openai", model: "text-embedding-3-small", dimensions: 512 },
      { provider: "openai", model: "custom", dimensions: 8, baseUrl: "https://emb.example/v1", revision: "r2", dtype: "fp16", instruction: "search" },
    ]) {
      const fingerprint = fingerprintOf(target);
      const merged = mergeEmbeddingSelection({ fingerprint, secretRef }, current);
      assert.equal(embeddingFingerprintId(fingerprintOf(merged)), embeddingFingerprintId(fingerprint), JSON.stringify(merged));
      assert.equal(merged.requestTimeoutMs, 3000);
      assert.equal(merged.local?.maxTokens, 99, "a remote provider ignores local options; they are kept for a later switch back");
    }
  });
});
