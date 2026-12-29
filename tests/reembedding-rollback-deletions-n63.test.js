/** N63-C-1: a rollback to the previous embedding generation keeps every deletion made since the switch. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "@lancedb/lancedb";

import { createEngine } from "../engine/create-engine.js";
import { ENGINE_INTERNALS } from "../engine/internals.js";
import { stableDirectoryCapabilitiesSupported } from "../lib/directory-capability.js";
import { createStubHost } from "../lib/host-services.js";
import { applyControlUiWriteAction, writeResultText } from "../lib/setup/control-ui-write.js";
import { normalizeEmbeddingConfig } from "../lib/providers/config-normalize.js";
import { EMBEDDINGGEMMA2_EMBEDDING_PROFILE } from "../lib/providers/local-model-artifacts.js";
import {
  createOpenClawEmbeddingSelectionMutator, createOpenClawEmbeddingSelectionReader, embeddingFingerprintFromNormalizedConfig,
} from "../lib/reembedding/runtime-config.js";
import { buildTombstone, recordRemoval, tombstoneRegistryDir } from "../lib/tombstone.js";
import { RPC_RESULTS_DE } from "../dist/control-ui/jev-key/catalog-de.js";
import { config, freshBaseDbPath, principal, seedAndGetId, userAgent, USER_PRINCIPAL } from "./helpers/shared-workspace-engine.js";
import { prepareEngineSharedBase } from "./helpers/win32-shared-owner.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const TIMEOUT = { timeout: 180_000 };
const NAMED = {
  ...TIMEOUT,
  skip: !stableDirectoryCapabilitiesSupported() && `fd-backed directory capabilities are unavailable on ${process.platform}`,
};
const PLUGIN = "memory-lancedb-namespaced";
const targetOf = (dimensions) => ({
  fingerprint: embeddingFingerprintFromNormalizedConfig(normalizeEmbeddingConfig({
    provider: "local-transformers", local: { model: EMBEDDINGGEMMA2_EMBEDDING_PROFILE.model, dimensions },
  })),
});
const provider = ({ fingerprint }) => {
  const vector = () => Array.from({ length: fingerprint.dimensions }, (_, i) => (i === 0 ? 1 : 0));
  return { embed: async () => vector(), embedQuery: async () => vector(), embedPassage: async () => vector(), embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} };
};
const anna = principal("anna", { user: USER_PRINCIPAL });

/** An engine whose configuration file survives a restart, like the gateway's. */
function installation(prefix, namespaces) {
  const baseDbPath = freshBaseDbPath(prefix);
  const stateDir = makeTempDir(`${prefix}state-`);
  const workspace = join(stateDir, "workspaces", "ws");
  mkdirSync(workspace, { recursive: true });
  const file = { config: { plugins: { entries: { [PLUGIN]: { config: { ...config(baseDbPath), ...(namespaces ? { namespaces } : {}) } } } } } };
  const settings = { failWrite: false };
  const runtime = {
    config: {
      current: () => structuredClone(file.config),
      async mutateConfigFile(options) {
        if (settings.failWrite) throw new Error("config write failed");
        const draft = structuredClone(file.config);
        const result = await options.mutate(draft, {});
        file.config = draft;
        return { result };
      },
    },
  };
  const host = () => createStubHost({
    stateDir, workspaceDir: async () => workspace, runtime,
    capabilities: {
      createEmbeddingSelectionMutator: () => createOpenClawEmbeddingSelectionMutator({ api: { runtime } }),
      readEmbeddingSelectionFromFile: () => createOpenClawEmbeddingSelectionReader({ api: { runtime } }),
    },
  });
  const pluginConfig = () => file.config.plugins.entries[PLUGIN].config;
  // The stub answers with the width of whatever generation is configured.
  const embeddings = () => provider({ fingerprint: { dimensions: pluginConfig().reembedding?.dimensions ?? 384 } });
  const open = () => prepareEngineSharedBase(createEngine(host(), pluginConfig(), { internals: { embeddings: embeddings(), reembeddingTargetProvider: provider } }));
  return { baseDbPath, open, pluginConfig, settings };
}

async function switchTo(engine, id, dimensions = 768) {
  const admin = engine.admin.reembedding;
  const token = (await admin.plan({ id, target: targetOf(dimensions) })).confirmation.token;
  let record = await admin.apply({ id, token });
  while (record.state === "running") record = await admin.resume({ id, token });
  await admin.validate({ id });
  await admin.switch({ id, token });
}

const recover = async (engine) => (await engine[ENGINE_INTERNALS].reembeddingSwitchRecovery.start()).state;
const rollback = (engine, id) => engine[ENGINE_INTERNALS].reembeddingSwitchRuntime.rollbackSwitch({ id, acknowledgeLostWrites: true });
const visible = async (engine, ids) => {
  const out = {};
  for (const [name, id] of Object.entries(ids)) {
    out[name] = await engine.memory.show(id, anna, userAgent).then(() => true, (error) => {
      assert.equal(error.code, "not-found");
      return false;
    });
  }
  return out;
};

describe("N63-C-1: rollback keeps deletions", () => {
  for (const [layout, namespaces] of [["flat", null], ["named", { activeWriteNamespace: "lancedb-namespaced" }]]) {
    it(`private, workspace and user memories deleted since the switch stay deleted (${layout} store without generation)`, namespaces ? NAMED : TIMEOUT, async () => {
      const place = installation(`rbd-${layout}-`, namespaces);
      const ids = {};
      let engine = place.open();
      try {
        for (const name of ["gone", "kept", "restored", "shared", "owned"]) {
          ids[name] = await seedAndGetId(engine, "anna", `${name.toUpperCase()}_CARD a fact about the ${name} lighthouse`, `${name} lighthouse`);
        }
        ids.workspaceCopy = (await engine.memory.share(ids.shared, "workspace", anna, userAgent)).sharedId;
        ids.userCopy = (await engine.memory.share(ids.owned, "user", anna, userAgent)).sharedId;
        await switchTo(engine, "m1");
      } finally { await engine.close({ budgetMs: 5_000 }); }

      engine = place.open();
      try {
        assert.equal(await recover(engine), "completed");
        for (const name of ["gone", "workspaceCopy", "userCopy"]) await engine.memory.forget(ids[name], anna, userAgent);
        // Deleted and brought back since the switch: the withdrawn note counts for nothing.
        recordRemoval(place.baseDbPath, "anna", { memoryId: ids.restored, source: "memory_forget" });
        recordRemoval(place.baseDbPath, "anna", { memoryId: ids.restored, source: "memory_import", restored: true });
        assert.equal((await rollback(engine, "m1")).state, "rolling_back");
        // Until the restart nothing can be deleted that the repeated list would miss.
        await assert.rejects(engine.memory.forget(ids.kept, anna, userAgent));
      } finally { await engine.close({ budgetMs: 5_000 }); }

      engine = place.open();
      try {
        // Already before the recovery has proved the store: the first recall must not see them.
        const expected = { gone: false, kept: true, restored: true, shared: true, owned: true, workspaceCopy: false, userCopy: false };
        assert.deepEqual(await visible(engine, ids), expected);
        assert.equal(await recover(engine), "rolled_back");
        assert.deepEqual(await visible(engine, ids), expected);
      } finally { await engine.close({ budgetMs: 5_000 }); }
    });
  }

  it("a rollback to an older generation repeats the deletions there", TIMEOUT, async () => {
    const place = installation("rbd-gen-");
    let engine = place.open();
    let ids;
    try {
      ids = {
        gone: await seedAndGetId(engine, "anna", "GONE_CARD a fact about the lighthouse", "lighthouse"),
        kept: await seedAndGetId(engine, "anna", "KEPT_CARD a fact about the harbour", "harbour"),
      };
      await switchTo(engine, "m1");
    } finally { await engine.close({ budgetMs: 5_000 }); }
    const first = place.pluginConfig().reembedding.activeGeneration;
    engine = place.open();
    try {
      assert.equal(await recover(engine), "completed");
      await switchTo(engine, "m2", 256);
    } finally { await engine.close({ budgetMs: 5_000 }); }
    engine = place.open();
    try {
      assert.equal(await recover(engine), "completed");
      await engine.memory.forget(ids.gone, anna, userAgent);
      await rollback(engine, "m2");
    } finally { await engine.close({ budgetMs: 5_000 }); }
    assert.equal(place.pluginConfig().reembedding.activeGeneration, first);
    engine = place.open();
    try {
      assert.equal(await recover(engine), "rolled_back");
      assert.deepEqual(await visible(engine, ids), { gone: false, kept: true });
    } finally { await engine.close({ budgetMs: 5_000 }); }
  });

  it("N64-C-1: a /forget without its final record is repeated if it deleted the row, one that failed is not", NAMED, async () => {
    const place = installation("rbd-open-", { activeWriteNamespace: "lancedb-namespaced" });
    let engine = place.open();
    const ids = {};
    try {
      for (const name of ["crashed", "running", "failed"]) {
        ids[name] = await seedAndGetId(engine, "anna", `${name.toUpperCase()}_CARD a fact about the ${name} lighthouse`, `${name} lighthouse`);
      }
      await switchTo(engine, "m1");
    } finally { await engine.close({ budgetMs: 5_000 }); }

    const registry = join(tombstoneRegistryDir(place.baseDbPath), "anna.jsonl");
    const records = () => readFileSync(registry, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    // Installed before the engine opens a table: it keeps the method it finds then.
    const table = await (await connect(join(place.baseDbPath, "generations", place.pluginConfig().reembedding.activeGeneration, "lancedb-namespaced", "anna"))).openTable("memories");
    const prototype = Object.getPrototypeOf(table);
    const { update } = prototype;
    let onUpdate = () => {};
    prototype.update = function (...args) {
      const written = update.apply(this, args);
      onUpdate(args[0]);
      return written;
    };
    engine = place.open();
    try {
      assert.equal(await recover(engine), "completed");
      await engine.memory.forget(ids.crashed, anna, userAgent);
      // The process ended between the row and the record, and before the row of the other card.
      const attempted = records().find((record) => record.status === "attempted");
      const refused = { ...attempted, ...buildTombstone({ card: await engine[ENGINE_INTERNALS].pool.withWriteDb("anna", (db) => db.getById(ids.failed)), agentId: "anna", refs: attempted.refs }), status: "attempted" };
      writeFileSync(registry, [attempted, refused].map((record) => `${JSON.stringify(record)}\n`).join(""));

      // The rollback starts while the row of the third one is written, its final record follows later.
      let back;
      onUpdate = ({ where }) => { if (where.includes(ids.running)) back ??= rollback(engine, "m1"); };
      await engine.memory.forget(ids.running, anna, userAgent);
      assert.equal((await back).state, "rolling_back");
      assert.deepEqual(records().map(({ memoryId, status }) => [memoryId, status]), [
        [ids.crashed, "attempted"], [ids.failed, "attempted"], [ids.running, "attempted"], [ids.running, "committed"],
      ]);
    } finally {
      prototype.update = update;
      table.close();
      await engine.close({ budgetMs: 5_000 });
    }

    engine = place.open();
    try {
      assert.equal(await recover(engine), "rolled_back");
      assert.deepEqual(await visible(engine, ids), { crashed: false, running: false, failed: true });
    } finally { await engine.close({ budgetMs: 5_000 }); }
  });

  it("a deletion that cannot be repeated stops the rollback before anything changes, and the next try finishes it", TIMEOUT, async () => {
    const place = installation("rbd-stop-");
    let engine = place.open();
    let ids;
    try {
      ids = { gone: await seedAndGetId(engine, "anna", "GONE_CARD a fact about the lighthouse", "lighthouse") };
      await switchTo(engine, "m1");
    } finally { await engine.close({ budgetMs: 5_000 }); }

    engine = place.open();
    const registry = join(tombstoneRegistryDir(place.baseDbPath), "anna.jsonl");
    try {
      assert.equal(await recover(engine), "completed");
      await engine.memory.forget(ids.gone, anna, userAgent);
      const intact = readFileSync(registry, "utf8");
      appendFileSync(registry, "damaged\n");
      const generation = place.pluginConfig().reembedding.activeGeneration;
      await assert.rejects(rollback(engine, "m1"), (error) => error.code === "rollback_deletions_failed" && /anna: corrupt registry lines/.test(error.message));
      assert.equal((await engine.admin.reembedding.status("m1")).state, "completed");
      assert.equal(place.pluginConfig().reembedding.activeGeneration, generation, "the target stays active");
      await engine[ENGINE_INTERNALS].pool.withWriteDb("anna", async (db) => assert.equal((await db.getById(ids.gone)).status, "deleted"));
      writeFileSync(registry, intact);
      // Interrupted after the deletions were repeated: the next try repeats them once more.
      place.settings.failWrite = true;
      await assert.rejects(rollback(engine, "m1"), /config write failed/);
      assert.equal((await engine.admin.reembedding.status("m1")).state, "completed");
      place.settings.failWrite = false;
      assert.equal((await rollback(engine, "m1")).state, "rolling_back");
    } finally { await engine.close({ budgetMs: 5_000 }); }

    engine = place.open();
    try {
      assert.equal(await recover(engine), "rolled_back");
      assert.deepEqual(await visible(engine, ids), { gone: false });
    } finally { await engine.close({ budgetMs: 5_000 }); }
  });

  it("the dashboard names the reason", async () => {
    const result = await applyControlUiWriteAction({
      action: "reembedding.switchback", form: new URLSearchParams({ migration: "m1", acknowledge: "yes" }), mode: "all", access: "admin",
      deps: { logger: { warn() {} }, audit: () => true, switchBackReembedding: async () => { throw Object.assign(new Error("x"), { code: "rollback_deletions_failed" }); } },
    });
    assert.deepEqual(result, { ok: false, code: "denied_deletions_open" });
    assert.ok(writeResultText(result.code));
    assert.ok(RPC_RESULTS_DE[result.code]);
  });
});
