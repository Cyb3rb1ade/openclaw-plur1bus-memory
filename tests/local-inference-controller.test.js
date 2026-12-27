import { test } from "node:test";
import assert from "node:assert/strict";
import { createInstanceController, INSTANCE_OPERATIONS } from "../adapter/openclaw/register-local-inference.js";
import { SHA } from "./helpers/local-inference-fake.js";
import { makeTempDir } from "./helpers/temp-dir.js";

// The controller never touches the file system itself; a fresh temp dir stays empty if so.
const STATE_ROOT = makeTempDir("li-controller-state-");

const PROFILE = { id: "emb", model: "org/emb", dimensions: 4, artifactSha256: SHA, pooling: "cls", tokenCap: 512 };

/** A config file that the writer reads from and writes to, like the host's mutateConfigFile. */
function fileWriter(initial) {
  const file = { block: initial, writes: 0 };
  return {
    file,
    updateLocalInference(update) {
      file.block = update(file.block);
      file.writes++;
      return Promise.resolve(file.block);
    },
  };
}

function fakes({ ready = {} } = {}) {
  const selects = [];
  const processes = { chat: { state: "idle", errorCode: null }, embedding: { state: "idle", errorCode: null } };
  const supervisor = {
    select: (slot, spec) => selects.push([slot, spec]),
    snapshot: () => processes,
    list: () => [],
    restart: slot => slot === "chat",
    stopSlot: async slot => { selects.push([slot, "stopSlot"]); },
    stop: async () => {},
    onChange: () => () => {},
  };
  const removed = [];
  const preparation = {
    status: ref => ({ state: ready[ref.slot] ? "ready" : "missing", bytesCompleted: 0, bytesTotal: 1, acceptedAt: null, errorCode: null }),
    installedCount: () => Object.values(ready).filter(Boolean).length,
    prepare: async () => ({ executable: "x", gguf: "y" }),
    install: async request => { removed.push(["install", request]); return { done: Promise.resolve({}) }; },
    installFile: async request => { removed.push(["installFile", request.file]); return { done: Promise.resolve({}) }; },
    cancel: async () => false,
    audit: async entry => { removed.push(["audit", entry.event]); return true; },
    remove: async ref => { removed.push(["remove", ref.slot]); },
    stop: async () => {},
  };
  return { supervisor, preparation, selects, removed };
}

const base = (extra = {}) => ({ embeddingProfiles: [PROFILE], ...extra });
const last = (selects, slot) => selects.findLast(([name]) => name === slot)?.[1];

test("only the stored target state starts a slot: run false selects nothing even when the files are ready", () => {
  const { supervisor, preparation, selects } = fakes({ ready: { chat: true, embedding: true } });
  const controller = createInstanceController({ cfg: { localInference: base({ local: { slots: { embedding: { profile: "emb" } } } }) },
    stateRoot: STATE_ROOT, supervisor, preparation });
  controller.reconcile();
  assert.deepEqual(selects.map(([slot, spec]) => [slot, spec]), [["chat", null], ["embedding", null]]);
});

test("run true with ready files selects a spec; without files it selects nothing", () => {
  const ready = fakes({ ready: { chat: true, embedding: false } });
  const block = base({ local: { threads: 2, slots: { chat: { run: true }, embedding: { profile: "emb", run: false } } } });
  createInstanceController({ cfg: { localInference: block }, stateRoot: STATE_ROOT, supervisor: ready.supervisor, preparation: ready.preparation, cores: 16 }).reconcile();
  const spec = last(ready.selects, "chat");
  assert.equal(spec.model, "d1-2b");
  assert.equal(spec.threads, 2);
  assert.equal(typeof spec.prepare, "function");
  assert.equal(last(ready.selects, "embedding"), null);

  const missing = fakes({ ready: { chat: false } });
  createInstanceController({ cfg: { localInference: block }, stateRoot: STATE_ROOT, supervisor: missing.supervisor, preparation: missing.preparation }).reconcile();
  assert.equal(last(missing.selects, "chat"), null);
});

test("the embedding slot gets pooling and token cap from its profile, and the thread sum stays within cores - 2", () => {
  const { supervisor, preparation, selects } = fakes({ ready: { chat: true, embedding: true } });
  const block = base({ local: { slots: { chat: { run: true }, embedding: { profile: "emb", run: true } } } });
  createInstanceController({ cfg: { localInference: block }, stateRoot: STATE_ROOT, supervisor, preparation, cores: 4 }).reconcile();
  const embedding = last(selects, "embedding");
  assert.deepEqual(embedding.embedding, { pooling: "cls", tokenCap: 512 });
  assert.equal(embedding.profileId, "emb");
  assert.equal(embedding.artifactSha256, SHA);
  assert.equal(embedding.threads + last(selects, "chat").threads, 2);
});

test("start stores the target state, needs installed files and applies it; stop undoes it", async () => {
  const f = fakes({ ready: { chat: false } });
  const writer = fileWriter({ uses: { decision: "local" } });
  const controller = createInstanceController({ cfg: { localInference: writer.file.block }, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  assert.deepEqual(await controller.apply({ operation: "start", slot: "chat" }, writer), { ok: false, code: "not_ready" });
  assert.equal(writer.file.writes, 0);
  const ready = fakes({ ready: { chat: true } });
  const live = createInstanceController({ cfg: { localInference: writer.file.block }, stateRoot: STATE_ROOT, supervisor: ready.supervisor, preparation: ready.preparation });
  assert.equal((await live.apply({ operation: "start", slot: "chat" }, writer)).code, "started");
  assert.equal(writer.file.block.local.slots.chat.run, true);
  assert.ok(last(ready.selects, "chat"));
  assert.equal((await live.apply({ operation: "stop", slot: "chat" }, writer)).code, "stopped");
  assert.equal(writer.file.block.local.slots.chat.run, false);
  assert.equal(last(ready.selects, "chat"), "stopSlot");
});

test("the update is computed from the block in the file, not from the controller's copy", async () => {
  const f = fakes();
  const writer = fileWriter({ uses: { decision: "off" } });
  const controller = createInstanceController({ cfg: { localInference: { uses: { decision: "off" } } }, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  // A hand edit lands in the file after the controller read its copy.
  writer.file.block = { uses: { decision: "off" }, probe: { intervalMs: 45_000 } };
  const result = await controller.apply({ operation: "set-use", use: "embeddingTarget", mode: "gpu" }, writer);
  assert.equal(result.ok, true);
  assert.equal(writer.file.block.probe.intervalMs, 45_000, "the hand edit survives");
  assert.equal(writer.file.block.uses.embeddingTarget, "gpu");
  assert.equal(controller.snapshot().configured, true);
});

test("set-use opens the media purposes behind the config writer only", async () => {
  const f = fakes();
  const controller = createInstanceController({ cfg: { localInference: { uses: { decision: "off" } } }, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  const writer = fileWriter({ uses: { decision: "off" } });
  for (const [use, mode] of [["mediaEmbedding", "gpu"], ["imageDescription", "local"]]) {
    const result = await controller.apply({ operation: "set-use", use, mode }, writer);
    assert.equal(result.ok, true, use);
    assert.equal(writer.file.block.uses[use], mode);
  }
  assert.deepEqual(await controller.apply({ operation: "set-use", use: "mediaEmbedding", mode: "gpu" }, null), { ok: false, code: "config_write_unavailable" });
});

test("replaceConfig adopts the new block; the old copy is gone", () => {
  const f = fakes({ ready: { chat: true } });
  const controller = createInstanceController({ cfg: { localInference: base({ local: { slots: { chat: { run: true } } } }) }, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  controller.reconcile();
  assert.ok(last(f.selects, "chat"));
  controller.replaceConfig({ localInference: base() });
  assert.equal(last(f.selects, "chat"), null);
});

test("dormant: no block means not awake and nothing is selected for start", () => {
  const f = fakes({ ready: { chat: true } });
  const controller = createInstanceController({ cfg: {}, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  assert.equal(controller.awake(), false);
  assert.equal(controller.snapshot().configured, false);
  const woken = createInstanceController({ cfg: { localInference: { uses: { decision: "gpu" } } }, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  assert.equal(woken.awake(), true);
  const installed = createInstanceController({ cfg: { localInference: {} }, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  assert.equal(installed.awake(), true, "an installed model alone wakes it");
  const empty = fakes();
  assert.equal(createInstanceController({ cfg: { localInference: {} }, stateRoot: STATE_ROOT, supervisor: empty.supervisor, preparation: empty.preparation }).awake(), false);
});

test("requests are validated strictly and need the config writer", async () => {
  const f = fakes();
  const controller = createInstanceController({ cfg: {}, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  for (const bad of [{}, { operation: "nope" }, { operation: "start" }, { operation: "start", slot: "gpu" }, { operation: "start", slot: "chat", extra: 1 },
    { operation: "set-use", use: "mediaEmbedding", mode: "x" }, { operation: "set-use", use: "decision", mode: "x" },
    { operation: "install", slot: "embedding", file: "/f" }, { operation: "install", slot: "chat", model: "d1-2b", file: "/f", sha256: "a", profile: "p" },
    { operation: "add", id: "g", baseUrl: 5 }, { operation: "probe", deep: "yes" }, { operation: "set-local" }]) {
    const result = await controller.apply(bad, fileWriter(undefined));
    assert.equal(result.ok, false, JSON.stringify(bad));
    assert.equal(result.code, "denied_value", JSON.stringify(bad));
  }
  assert.deepEqual(await controller.apply({ operation: "set-use", use: "decision", mode: "gpu" }, null), { ok: false, code: "config_write_unavailable" });
  assert.ok(INSTANCE_OPERATIONS.includes("set-local") && INSTANCE_OPERATIONS.length === 21);
});

test("set-use refuses embeddingTarget off while the engine uses the local-inference provider", async () => {
  const f = fakes();
  const writer = fileWriter({ uses: { embeddingTarget: "gpu" }, embeddingProfiles: [PROFILE] });
  const controller = createInstanceController({ cfg: { localInference: writer.file.block, embedding: { provider: "local-inference", instance: { profile: "emb" } } },
    stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  const result = await controller.apply({ operation: "set-use", use: "embeddingTarget", mode: "off" }, writer);
  assert.equal(result.code, "instance_in_use");
  assert.equal(writer.file.block.uses.embeddingTarget, "gpu");
  assert.equal((await controller.apply({ operation: "profile-remove", id: "emb" }, writer)).code, "instance_in_use");
});

test("endpoint operations: a forbidden address is refused before any write, egress binds to the host", async () => {
  const f = fakes();
  const writer = fileWriter(undefined);
  const controller = createInstanceController({ cfg: {}, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation,
    resolveHost: async () => ["100.64.0.7"] });
  const refused = await controller.apply({ operation: "add", id: "gpu1", baseUrl: "http://169.254.169.254" }, writer);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "forbidden-address");
  assert.equal(writer.file.writes, 0);
  const added = await controller.apply({ operation: "add", id: "gpu1", baseUrl: "http://gpu.tailnet.ts.net:8080", priority: 5 }, writer);
  assert.equal(added.ok, true);
  assert.equal(added.egressRequired, true);
  assert.equal(writer.file.block.endpoints[0].acknowledgeDataEgress, undefined);
  assert.equal((await controller.apply({ operation: "add", id: "gpu1", baseUrl: "http://gpu.tailnet.ts.net:8080" }, writer)).code, "endpoint_exists");
  assert.equal((await controller.apply({ operation: "add", id: "local", baseUrl: "http://gpu.tailnet.ts.net:8080" }, writer)).code, "reserved");
  const acknowledged = await controller.apply({ operation: "acknowledge-egress", id: "gpu1" }, writer);
  assert.equal(acknowledged.ok, true);
  assert.match(writer.file.block.endpoints[0].acknowledgedHostHash, /^[a-f0-9]{64}$/);
  assert.equal((await controller.apply({ operation: "revoke-egress", id: "gpu1" }, writer)).ok, true);
  assert.equal(writer.file.block.endpoints[0].acknowledgedHostHash, undefined);
  assert.equal((await controller.apply({ operation: "remove", id: "gpu1" }, writer)).ok, true);
  assert.deepEqual(f.removed.at(-1), ["audit", "inference.endpoint_removed"]);
  assert.equal((await controller.apply({ operation: "remove", id: "gpu1" }, writer)).code, "endpoint_unknown");
});

test("install: chat goes to the preparation, an embedding name alone is not pinned, a file needs a known profile", async () => {
  const f = fakes();
  const writer = fileWriter({ embeddingProfiles: [PROFILE] });
  const controller = createInstanceController({ cfg: { localInference: writer.file.block }, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  assert.equal((await controller.apply({ operation: "install", slot: "chat", model: "kev-4b", acceptLicense: true }, writer)).code, "install_started");
  assert.equal(writer.file.block.local.slots.chat.model, "kev-4b");
  assert.deepEqual(f.removed.at(-1), ["install", { slot: "chat", model: "kev-4b", acceptLicense: true }]);
  assert.deepEqual(await controller.apply({ operation: "install", slot: "embedding", model: "emb" }, writer), { ok: false, code: "artifact_not_pinned" });
  assert.equal((await controller.apply({ operation: "install", slot: "embedding", model: "nope" }, writer)).code, "invalid_model");
  assert.equal((await controller.apply({ operation: "install", slot: "embedding", file: "/m.gguf", sha256: SHA, profile: "nope" }, writer)).code, "profile_unknown");
  assert.equal((await controller.apply({ operation: "install", slot: "chat", file: "/m.gguf", sha256: SHA, profile: "emb" }, writer)).code, "denied_value");
  assert.equal((await controller.apply({ operation: "install", slot: "embedding", file: "/m.gguf", sha256: SHA, profile: "emb" }, writer)).code, "install_started");
  assert.equal(writer.file.block.local.slots.embedding.profile, "emb");
});

test("uninstall stops the slot, clears its target state and removes the files", async () => {
  const f = fakes({ ready: { chat: true } });
  const writer = fileWriter({ local: { slots: { chat: { run: true } } } });
  const controller = createInstanceController({ cfg: { localInference: writer.file.block }, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation });
  assert.equal((await controller.apply({ operation: "uninstall", slot: "chat" }, writer)).code, "uninstalled");
  assert.equal(writer.file.block.local.slots.chat.run, false);
  assert.deepEqual(f.removed.at(-1), ["remove", "chat"]);
  const remove = f.preparation.remove;
  f.preparation.remove = async ref => { await remove(ref); return false; };
  assert.equal((await controller.apply({ operation: "uninstall", slot: "chat" }, writer)).code, "uninstalled_audit_failed");
  assert.ok(f.selects.some(([slot, spec]) => slot === "chat" && spec === "stopSlot"));
});

test("probe goes through the runtime; restart asks the supervisor", async () => {
  const f = fakes();
  const probes = [];
  const runtime = { replaceConfig() {}, start() {}, stop() {}, probe: async options => { probes.push(options); return [{ id: "gpu1", ok: true }]; } };
  const controller = createInstanceController({ cfg: {}, stateRoot: STATE_ROOT, supervisor: f.supervisor, preparation: f.preparation, runtime });
  assert.deepEqual(await controller.apply({ operation: "probe", id: "gpu1", deep: true }, null), { ok: true, code: "probed", reports: [{ id: "gpu1", ok: true }] });
  assert.deepEqual(probes, [{ id: "gpu1", deep: true }]);
  assert.equal((await controller.apply({ operation: "restart", slot: "chat" }, null)).code, "restart_started");
  assert.equal((await controller.apply({ operation: "restart", slot: "embedding" }, null)).code, "restart_unchanged");
});

test("endpoint removal waits for the audit and distinguishes a missing log from a failed removal", async () => {
  const f = fakes();
  const writer = fileWriter({ endpoints: [{ id: "gpu1", baseUrl: "http://127.0.0.1:8080" }] });
  const audit = Promise.withResolvers();
  f.preparation.audit = () => audit.promise;
  const controller = createInstanceController({ cfg: { localInference: writer.file.block }, stateRoot: STATE_ROOT,
    supervisor: f.supervisor, preparation: f.preparation });
  let finished = false;
  const pending = controller.apply({ operation: "remove", id: "gpu1" }, writer).then(result => { finished = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writer.file.block.endpoints, []);
  assert.equal(finished, false);
  audit.resolve(false);
  assert.deepEqual(await pending, { ok: true, code: "removed_audit_failed", id: "gpu1" });
});
