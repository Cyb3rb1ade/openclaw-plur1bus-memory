import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { appendNeoVectorsToDir, createNeoStore, readNeoVectorIdsFromDir, searchNeoCandidatesGlobal } from "../lib/neo-arch.js";
import { getNeoVectorSpace, readNeoVectorSpaceMarker, setNeoVectorSpace } from "../lib/neo-vector-space.js";
import { createMigrationConfirmation } from "../lib/reembedding/confirmation.js";
import { createNeoSidecar } from "../lib/reembedding/neo-sidecar.js";
import { createReembeddingLifecycle } from "../lib/reembedding/lifecycle.js";
import { createReembeddingSwitchRecovery, createReembeddingSwitchRuntime } from "../lib/reembedding/switch-runtime.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const SOURCE_SPACE = "embedding:v1:sha256:" + "a".repeat(64);
const TARGET_SPACE = "embedding:v1:sha256:" + "b".repeat(64);
const REQUESTER = { agentId: "agent-a", workspaceKey: "ws", requesterAgentId: "agent-a", requesterWorkspaceKey: "ws" };
const NOW = Date.parse("2026-12-10T00:00:00Z");

function candidate(id, statement) {
  return {
    id, workspaceKey: "ws", agentId: "agent-a", statement, normalizedStatement: statement.toLowerCase(),
    sourceTurnIds: ["t"], status: "candidate", embeddingStatus: "pending", impact: "low",
    visibility: { scope: "agent_private" },
    origin: { kind: "user_claim", role: "user", trustLevel: "user_asserted", sourceTurnIds: ["t"], capturedBy: "test" },
    createdAt: new Date(NOW - 86_400_000).toISOString(),
  };
}

// Old space: [1,0,0]; new space: 4 dimensions, derived from the text length.
const oldVector = (id) => (id === "c-b" ? [0, 1, 0] : [1, 0, 0]);
const newVector = (text) => [text.length, 1, 0, 0];

describe("Neo sidecar re-embedding (7.27.0)", () => {
  let root;
  let neoRoot;
  let generations;
  let record;
  let confirmation;
  let calls;
  let sidecar;
  const records = new Map();
  const stateStore = { get: (id) => records.get(id) ?? null };
  const provider = { embedBatch: async (texts) => { calls.push(texts.length); return texts.map(newVector); } };

  const seed = async () => {
    const store = createNeoStore(neoRoot, "ws");
    const items = [candidate("c-a", "Der Server steht im Keller."), candidate("c-b", "Eva trinkt Tee."), candidate("c-c", "Drei.")];
    store.appendCandidates(items);
    store.appendEmbeddingQueue(items);
    await store.drainEmbeddingQueue({ impact: "low", maxItems: 10, embedder: (_t, target) => oldVector(target.id), dimensions: 3 });
    return store;
  };

  const build = (extra = {}) => createNeoSidecar({
    neoRoot,
    stateStore,
    generationPath: (generation) => (existsSync(join(generations, generation)) ? join(generations, generation) : null),
    getProvider: async () => provider,
    sleep: async () => {},
    limits: { localBatchSize: 2, remoteBatchSize: 2 },
    ...extra,
  });

  beforeEach(async () => {
    root = makeTempDir("neo-sidecar-");
    neoRoot = join(root, "_neo");
    generations = join(root, "generations");
    mkdirSync(join(generations, "gen-new"), { recursive: true });
    calls = [];
    confirmation = createMigrationConfirmation({ planDigest: "sha256:" + "c".repeat(64), expiresAt: Date.now() + 60_000 });
    record = {
      id: "mig-1",
      state: "ready_to_switch",
      confirmation: confirmation.persisted,
      source: { fingerprintId: SOURCE_SPACE, generation: "legacy-active" },
      target: { generation: "gen-new", fingerprintId: TARGET_SPACE, fingerprint: { provider: "openai", dimensions: 4 } },
      receipts: { copy: { phase: "done" } },
    };
    records.clear();
    records.set(record.id, record);
    await seed();
    sidecar = build();
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
  });
  afterEach(() => { setNeoVectorSpace(neoRoot, null); });

  it("scans only candidates that have a vector today", () => {
    const [workspace] = sidecar.scan();
    assert.equal(workspace.items.length, 3);
    assert.deepEqual(workspace.items.map((item) => item.id), ["c-a", "c-b", "c-c"]);
  });

  it("re-embeds into a private directory, resumes by id, and leaves the live sidecar alone", async () => {
    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    const status = sidecar.status("mig-1");
    assert.equal(status.state, "complete");
    assert.equal(status.rowsDone, 3);
    assert.equal(status.percent, 100);
    assert.deepEqual(calls, [2, 1]);
    const live = createNeoStore(neoRoot, "ws");
    assert.equal(live.readVector("c-a").length, 3, "live vectors stay in the old space");
    // A second job only embeds what is missing.
    calls.length = 0;
    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    assert.deepEqual(calls, []);
  });

  it("records a failure that happens before the job body, without an unhandled rejection", async () => {
    const broken = build({ getProvider: async () => { throw Object.assign(new Error("instance not running"), { code: "unavailable" }); } });
    await broken.start({ id: "mig-1", token: confirmation.token });
    await broken.whenIdle();
    assert.equal(broken.status("mig-1").state, "failed");
    assert.equal(broken.status("mig-1").error.code, "unavailable");
    await broken.stop?.();
  });

  it("refuses a wrong token and a missing target generation", async () => {
    await assert.rejects(sidecar.start({ id: "mig-1", token: "reemb_v1_" + "x".repeat(43) }), { code: "invalid_token" });
    records.set("mig-2", { ...record, id: "mig-2", target: { ...record.target, generation: "gen-missing" } });
    await assert.rejects(sidecar.start({ id: "mig-2", token: confirmation.token }), { code: "neo_sidecar_target_missing" });
  });

  it("fails with a code on a dimension mismatch and can be started again", async () => {
    const bad = { embedBatch: async (texts) => texts.map(() => [1, 2]) };
    const failing = build({ getProvider: async () => bad });
    await failing.start({ id: "mig-1", token: confirmation.token });
    await failing.whenIdle();
    assert.equal(failing.status("mig-1").state, "failed");
    assert.equal(failing.status("mig-1").error.code, "neo_dimension_mismatch");
    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    assert.equal(sidecar.status("mig-1").state, "complete");
  });

  it("pauses at a batch boundary and keeps the progress", async () => {
    const slow = build({ getProvider: async () => ({ embedBatch: async (texts) => { slow.pause({ id: "mig-1" }); return texts.map(newVector); } }) });
    await slow.start({ id: "mig-1", token: confirmation.token });
    await slow.whenIdle();
    assert.equal(slow.status("mig-1").state, "paused");
  });

  it("blocks the switch until the Neo vectors are re-embedded or skipped", async () => {
    await assert.rejects(sidecar.prepareSwitch(record), { code: "neo_sidecar_pending" });
  });

  it("ignores legacy migrations and workspaces without vectors", async () => {
    assert.deepEqual(await sidecar.prepareSwitch({ ...record, receipts: {} }), { required: false, mode: "legacy" });
    const empty = build({ listWorkspaces: () => [] });
    assert.deepEqual(await empty.prepareSwitch(record), { required: false });
  });

  it("adopts the new sidecar on switch and restores the old one on revert", async () => {
    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    const result = await sidecar.prepareSwitch(record);
    assert.equal(result.mode, "complete");
    const live = createNeoStore(neoRoot, "ws");
    assert.equal(readNeoVectorSpaceMarker(live.paths.workspaceDir).space, TARGET_SPACE);
    // The engine of the old space sees nothing; the engine of the new space sees the new vectors.
    assert.equal(live.readVector("c-a"), undefined);
    setNeoVectorSpace(neoRoot, TARGET_SPACE);
    assert.equal(live.readVector("c-a").length, 4);
    const search = searchNeoCandidatesGlobal(live, { queryVector: newVector("Der Server steht im Keller."), requester: REQUESTER, now: NOW, minSimilarity: 0.9 });
    assert.equal(search.hits[0].item.id, "c-a");

    await sidecar.revertSwitch(record);
    assert.equal(readNeoVectorSpaceMarker(live.paths.workspaceDir), null);
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
    assert.deepEqual(live.readVector("c-b"), [0, 1, 0]);
    assert.equal(sidecar.status("mig-1").adopted, false);
  });

  it("embeds a small remainder under the gate and refuses a large one", async () => {
    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    const live = createNeoStore(neoRoot, "ws");
    const extra = [candidate("c-d", "Neu dazugekommen.")];
    live.appendCandidates(extra);
    live.appendEmbeddingQueue(extra);
    await live.drainEmbeddingQueue({ impact: "low", maxItems: 10, embedder: () => [1, 0, 0], dimensions: 3 });
    const tight = build({ limits: { freezeMaxIds: 1 } });
    await tight.prepareSwitch(record);
    assert.equal(createNeoStore(neoRoot, "ws").vectorIds().size, 4);
    await tight.revertSwitch(record);
    // Two missing ids exceed freezeMaxIds 1.
    const more = [candidate("c-e", "Noch eins."), candidate("c-f", "Und noch eins.")];
    live.appendCandidates(more);
    live.appendEmbeddingQueue(more);
    await live.drainEmbeddingQueue({ impact: "low", maxItems: 10, embedder: () => [1, 0, 0], dimensions: 3 });
    await assert.rejects(tight.prepareSwitch(record), { code: "neo_sidecar_incomplete" });
    assert.equal(readNeoVectorSpaceMarker(live.paths.workspaceDir), null, "nothing was adopted");
  });

  it("skips explicitly: the old vectors stay but the new space never sees them", async () => {
    await sidecar.skip({ id: "mig-1" });
    assert.equal(sidecar.status("mig-1").state, "skipped");
    assert.equal((await sidecar.prepareSwitch(record)).mode, "skipped");
    const live = createNeoStore(neoRoot, "ws");
    assert.equal(readNeoVectorSpaceMarker(live.paths.workspaceDir).space, SOURCE_SPACE);
    setNeoVectorSpace(neoRoot, TARGET_SPACE);
    assert.equal(live.readVector("c-a"), undefined);
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
    assert.equal(live.readVector("c-a").length, 3, "switch back: the source space matches again");
  });

  it("does not write vectors of another space into a mismatched sidecar", async () => {
    await sidecar.skip({ id: "mig-1" });
    await sidecar.prepareSwitch(record);
    setNeoVectorSpace(neoRoot, TARGET_SPACE);
    const live = createNeoStore(neoRoot, "ws");
    const more = [candidate("c-z", "Nach dem Umschalten.")];
    live.appendCandidates(more);
    live.appendEmbeddingQueue(more);
    await live.drainEmbeddingQueue({ impact: "low", maxItems: 10, embedder: () => [1, 0, 0, 0], dimensions: 4 });
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
    assert.equal(live.readVector("c-z"), undefined);
    assert.equal(live.vectorIds().size, 3);
  });

  it("is wired into the switch runtime: a prepare failure keeps the migration ready", async () => {
    const transitions = [];
    const store = {
      get: () => record,
      transition: async (...args) => { transitions.push(args); return record; },
      update: async () => record,
    };
    const gate = { enter: async () => {}, exit: async () => {} };
    const runtime = createReembeddingSwitchRuntime({
      stateStore: store,
      maintenanceGate: gate,
      mutateSelection: async () => { throw new Error("must not be reached"); },
      prepareNeoSidecar: sidecar.prepareSwitch,
      revertNeoSidecar: sidecar.revertSwitch,
    });
    const switching = { ...record, receipts: { copy: {}, validation: { semanticRecall: true } }, source: { ...record.source, fingerprint: { provider: "local-transformers" } } };
    store.get = () => switching;
    await assert.rejects(runtime.switchGeneration({ id: "mig-1", token: confirmation.token }), { code: "neo_sidecar_pending" });
    assert.equal(transitions.length, 0, "no state change before the Neo vectors are handled");
  });

  it("keeps the 7.26.1 behavior without a registered space or marker", async () => {
    setNeoVectorSpace(neoRoot, null);
    assert.equal(getNeoVectorSpace(neoRoot), null);
    const live = createNeoStore(neoRoot, "ws");
    assert.equal(live.readVector("c-a").length, 3);
    assert.equal(existsSync(join(live.paths.workspaceDir, "vector-space.json")), false);
    const search = searchNeoCandidatesGlobal(live, { queryVector: [1, 0, 0], requester: REQUESTER, now: NOW, minSimilarity: 0.5 });
    assert.ok(search.hits.length >= 2);
  });

  describe("review fixes", () => {
    let failOpen;
    const adoptedSidecar = async () => {
      failOpen = false;
      const guarded = build({ openStore: (name, options) => {
        if (failOpen && options === undefined) throw new Error("workspace cannot be opened");
        return createNeoStore(neoRoot, name, options);
      } });
      await guarded.start({ id: "mig-1", token: confirmation.token });
      await guarded.whenIdle();
      return guarded;
    };

    it("reports a workspace that cannot be reverted and keeps the backup until a retry succeeds", async () => {
      const guarded = await adoptedSidecar();
      await guarded.prepareSwitch(record);
      failOpen = true;
      const first = await guarded.revertSwitch(record);
      assert.equal(first.complete, false);
      assert.deepEqual(first.failed, [basename(createNeoStore(neoRoot, "ws").paths.workspaceDir)]);
      assert.equal(guarded.status("mig-1").adopted, true, "still adopted: nothing was released");
      assert.equal(guarded.status("mig-1").revertIncomplete, true);
      assert.equal(guarded.holdsBackup(record), true);
      failOpen = false;
      const second = await guarded.revertSwitch(record);
      assert.equal(second.complete, true);
      assert.equal(guarded.status("mig-1").adopted, false);
      assert.equal(guarded.holdsBackup(record), false);
      assert.equal(readNeoVectorSpaceMarker(createNeoStore(neoRoot, "ws").paths.workspaceDir), null);
    });

    it("persists the adoption before the first workspace is touched (crash window)", async () => {
      let adoptedAtCall = null;
      const spied = build({ openStore: (name, options) => {
        const store = createNeoStore(neoRoot, name, options);
        return { ...store, adoptVectorSidecar: (opts) => {
          adoptedAtCall = spied.status("mig-1").adopted;
          return store.adoptVectorSidecar(opts);
        } };
      } });
      await spied.start({ id: "mig-1", token: confirmation.token });
      await spied.whenIdle();
      await spied.prepareSwitch(record);
      assert.equal(adoptedAtCall, true, "a crash inside the loop leaves a marker for recovery and discard");
    });

    it("keeps the adoption marker when a restore after a failed adoption fails too", async () => {
      const broken = build({ openStore: (name, options) => {
        const store = createNeoStore(neoRoot, name, options);
        return {
          ...store,
          adoptVectorSidecar: (opts) => { store.adoptVectorSidecar(opts); throw new Error("died after the swap"); },
          restoreVectorSidecar: () => { throw new Error("restore failed"); },
        };
      } });
      await broken.start({ id: "mig-1", token: confirmation.token });
      await broken.whenIdle();
      await assert.rejects(broken.prepareSwitch(record), /died after the swap/);
      assert.equal(broken.status("mig-1").revertIncomplete, true);
      assert.equal(broken.holdsBackup(record), true, "the backup is not released while a workspace is unrestored");
      const retry = await sidecar.revertSwitch(record);
      assert.equal(retry.complete, true);
      assert.equal(sidecar.holdsBackup(record), false);
    });

    it("reports vectors that cannot be re-embedded and keeps them in neo-backup", async () => {
      const live = createNeoStore(neoRoot, "ws");
      appendNeoVectorsToDir(live.paths.workspaceDir, [{ id: "behavior-card-1", vector: [0, 0, 1] }, { id: "turn-1", vector: [0, 1, 1] }]);
      await sidecar.start({ id: "mig-1", token: confirmation.token });
      await sidecar.whenIdle();
      const result = await sidecar.prepareSwitch(record);
      const dirName = basename(live.paths.workspaceDir);
      assert.deepEqual(result.unmigratedVectors, { [dirName]: 2 });
      assert.deepEqual(sidecar.status("mig-1").unmigratedVectors, { [dirName]: 2 });
      setNeoVectorSpace(neoRoot, TARGET_SPACE);
      assert.equal(live.vectorIds().has("behavior-card-1"), false);
      const backup = readNeoVectorIdsFromDir(join(generations, "gen-new", "neo-backup", dirName));
      assert.ok(backup.has("behavior-card-1") && backup.has("turn-1"), "the old index is kept");
      assert.equal(sidecar.holdsBackup(record), true);
      await sidecar.revertSwitch(record);
      setNeoVectorSpace(neoRoot, SOURCE_SPACE);
      assert.ok(live.vectorIds().has("behavior-card-1"), "revert brings them back");
    });

    it("masks the adopted sidecar for the old engine right after the adoption", async () => {
      setNeoVectorSpace(neoRoot, null);
      await sidecar.start({ id: "mig-1", token: confirmation.token });
      await sidecar.whenIdle();
      await sidecar.prepareSwitch(record);
      assert.equal(getNeoVectorSpace(neoRoot), SOURCE_SPACE);
      assert.equal(createNeoStore(neoRoot, "ws").readVector("c-a"), undefined);
    });

    const lifecycleFor = (neo, removed) => createReembeddingLifecycle({
      stateStore: {
        get: (id) => records.get(id) ?? null,
        list: () => [...records.values()],
        transition: async (id, _from, to, { patch }) => { const next = { ...records.get(id), ...patch, state: to }; records.set(id, next); return next; },
        update: async (id, { patch }) => { const next = { ...records.get(id), ...patch }; records.set(id, next); return next; },
      },
      backend: {
        listGenerations: async () => [{ generation: "gen-new", manifest: { generation: "gen-new" }, mtimeMs: 0, bytes: 10 }, { generation: "gen-orphan", manifest: null, mtimeMs: 0, bytes: 5 }],
        removeGeneration: async (generation) => { removed.push(generation); return { removed: true, bytes: 10 }; },
      },
      appendAudit: () => true,
      now: () => NOW + 365 * 86_400_000,
      neoSidecar: neo,
    });

    it("cancel gives an adopted Neo sidecar back before the migration ends", async () => {
      await sidecar.start({ id: "mig-1", token: confirmation.token });
      await sidecar.whenIdle();
      await sidecar.prepareSwitch(record);
      const lifecycle = lifecycleFor(sidecar, []);
      await lifecycle.cancel({ id: "mig-1" });
      assert.equal(records.get("mig-1").state, "cancelled");
      assert.equal(sidecar.status("mig-1").adopted, false);
      assert.equal(readNeoVectorSpaceMarker(createNeoStore(neoRoot, "ws").paths.workspaceDir), null);
    });

    it("discard and cleanup never remove a generation that still holds the previous Neo vectors", async () => {
      const guarded = await adoptedSidecar();
      await guarded.prepareSwitch(record);
      records.set("mig-1", { ...record, state: "failed" });
      failOpen = true;
      const removed = [];
      const lifecycle = lifecycleFor(guarded, removed);
      await assert.rejects(lifecycle.discard({ id: "mig-1" }), { code: "neo_revert_incomplete" });
      const report = await lifecycle.cleanup({ graceDays: 1, apply: true });
      assert.deepEqual(removed, []);
      assert.ok(report.kept.some((entry) => entry.generation === "gen-new" && entry.reason === "neo_backup"));
      assert.ok(report.kept.some((entry) => entry.generation === "gen-orphan" && entry.reason === "unowned"), "a directory nobody owns is reported, not removed");
      failOpen = false;
      const discarded = await lifecycle.discard({ id: "mig-1" });
      assert.equal(discarded.removed, true);
      assert.deepEqual(removed, ["gen-new"]);
    });

    it("recovery gives an adopted sidecar of a ready_to_switch migration back after a crash", async () => {
      await sidecar.start({ id: "mig-1", token: confirmation.token });
      await sidecar.whenIdle();
      await sidecar.prepareSwitch(record);
      assert.equal(sidecar.holdsBackup(record), true);
      const recovery = createReembeddingSwitchRecovery({
        stateStore: { get: (id) => records.get(id), list: () => [...records.values()] },
        readActiveSelection: async () => ({ generation: null }),
        mutateSelection: async () => { throw new Error("config must not change"); },
        probeRuntime: async () => { throw new Error("no probe expected"); },
        revertNeoSidecar: sidecar.revertSwitch,
      });
      await recovery.start();
      assert.equal(sidecar.holdsBackup(record), false);
      assert.equal(readNeoVectorSpaceMarker(createNeoStore(neoRoot, "ws").paths.workspaceDir), null);
    });

    it("a failing Neo revert during recovery does not turn into a probe failure or flip the config", async () => {
      const transitions = [];
      const switching = {
        ...record, state: "switching", revision: 3,
        source: { ...record.source, generation: "gen-old", fingerprint: { provider: "local-transformers", dimensions: 3 }, selection: { mode: "legacy" } },
        target: { ...record.target, selection: { mode: "generation" } },
      };
      const recovery = createReembeddingSwitchRecovery({
        stateStore: {
          get: () => switching, list: () => [switching],
          transition: async (id, from, to, { patch }) => { transitions.push({ from, to, patch }); return { ...switching, state: to }; },
          update: async () => switching,
        },
        readActiveSelection: async () => ({ generation: null }),
        mutateSelection: async () => { throw new Error("config must not change"); },
        probeRuntime: async () => ({ readiness: true, store: true, recall: true }),
        revertNeoSidecar: async () => { throw new Error("neo revert exploded"); },
      });
      await recovery.start();
      assert.equal(transitions.length, 1);
      assert.equal(transitions[0].to, "failed");
      assert.equal(transitions[0].patch.error.neoRevertIncomplete, true);
    });
  });
});
