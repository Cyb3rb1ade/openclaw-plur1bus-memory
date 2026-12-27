import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, mkdtempSync, writeFileSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { computeContentHash, recordKnowledgePromotion } from "../lib/jobs/schicht15-tracker.js";
import { readKnowledgePending, removeKnowledgePending } from "../engine/knowledge/knowledge-pending.js";
import plugin, { MemoryDB } from "../index.js";
import {
  prepareReviewBundle,
  updateReviewBundleItems,
} from "../lib/obsidian-control-room.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { loadOwnedReviewBundle, updateOwnedReviewBundle } from "../lib/obsidian-review-authority.js";
import { recordOwnedVaultConfirmation } from "../lib/obsidian-vault-authority.js";
import { createWorkspacePolicyStore } from "../lib/workspace-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const VECTOR_DIM = 384;
const AGENT_ID = "control-room-agent";
const WORKSPACE_KEY = "control-room-workspace";
const OWNER_USER_ID = "control-room-owner";
const OWNER_CHAT_ID = "control-room-chat";

const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) {
    return { baseSessionKey: value, threadId: "" };
  },
  normalizeOptionalAccountId(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
  normalizeMessageChannel(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
});

function makeApi(baseDbPath, vaultPath) {
  const commands = [];
  const shutdownHandlers = [];
  const noop = () => {};
  return {
    pluginConfig: {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
      merging: { enabled: false },
      schicht15: { enabled: true, minImportance: 0.1 },
      obsidianBridge: { enabled: false, vaultPath, mode: "apply", allowWrite: true, dryRun: false },
      autoCapture: false,
      autoRecall: false,
      neo: { enabled: false },
      gc: { enabled: false },
      security: {
        allowedUserIds: [OWNER_USER_ID],
        allowedChatIds: [OWNER_CHAT_ID],
      },
    },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    runtime: {
      agent: {
        async resolveAgentWorkspaceDir(config) { return config?.workspaceDir || baseDbPath; },
      },
    },
    resolvePath: (value) => value,
    registerCommand(command) { commands.push(command); },
    registerTool: noop,
    registerService(service) { if (service.rebuildDashboards) this.bridge = service; },
    on(event, handler) {
      if (event === "gateway_stop") shutdownHandlers.push(handler);
    },
    _commands: commands,
    _shutdownHandlers: shutdownHandlers,
  };
}

function bundlePath(vaultPath, bundleId) {
  return join(vaultPath, "plur1bus", "review-bundles", `${bundleId}.items.json`);
}

function readBundle(vaultPath, bundleId) {
  return JSON.parse(readFileSync(bundlePath(vaultPath, bundleId), "utf8"));
}

describe("registered Obsidian Control-Room memory apply", () => {
  let api;
  let baseDbPath;
  let bundleId;
  let originalEmbed;
  let originalStore;
  let vaultPath;
  let workspaceDir;
  let mutationPolicy;
  let prepare;

  beforeEach(async () => {
    baseDbPath = join(makeTempDir("plur1bus-control-room-db-"), "db");
    mkdirSync(baseDbPath);
    vaultPath = makeTempDir("plur1bus-control-room-vault-");
    workspaceDir = makeTempDir("plur1bus-control-room-workspace-");
    bundleId = `rb-${randomUUID()}`;

    originalEmbed = LocalTransformersEmbeddingProvider.prototype.embedPassage;
    originalStore = MemoryDB.prototype.store;
    LocalTransformersEmbeddingProvider.prototype.embedPassage = async () => Array(VECTOR_DIM).fill(0.125);

    const obsidianConfig = { vaultPath };
    const authorityCtx = {
      agentId: AGENT_ID,
      workspaceIdentity: `workspace-dir:v1:${realpathSync(workspaceDir)}`,
    };
    mutationPolicy = parseObsidianCommandPlan(["review", "apply"], {
      memoryCtx: authorityCtx,
      baseDbPath,
      mode: "apply",
      allowWrite: true,
      vaultConfirmed: true,
      actionConfirmed: true,
    }).mutationPolicy;
    prepare = async () => {
      const prepared = await prepareReviewBundle(obsidianConfig, {
        agentId: AGENT_ID,
        workspaceKey: WORKSPACE_KEY,
        workspaceDir,
        bundleId,
        mutationPolicy,
        proposals: [{
          type: "memory_promotion",
          risk: "low",
          text: "Approved Control-Room memory",
          category: "fact",
          scope: "workspace",
          origin: "internal",
          reason: "Regression fixture for approved memory apply.",
        }],
      });
      assert.equal(prepared.items.length, 1, "fixture should prepare one memory item");
      updateReviewBundleItems(obsidianConfig, bundleId, "approve", "all", {
        agentId: AGENT_ID,
        workspaceKey: authorityCtx.workspaceIdentity,
        mutationPolicy,
      });
    };
    await prepare();
    recordOwnedVaultConfirmation({
      baseDbPath,
      memoryCtx: authorityCtx,
      vaultPath,
      confirmationValidated: true,
      confirmationNonce: randomUUID(),
    });

    api = makeApi(baseDbPath, vaultPath);
    plugin.register(api, { importRouting: async () => routingCapability });
  });

  afterEach(async () => {
    MemoryDB.prototype.store = originalStore;
    LocalTransformersEmbeddingProvider.prototype.embedPassage = originalEmbed;
    for (const shutdown of api?._shutdownHandlers || []) await shutdown();
    for (const dir of [baseDbPath, vaultPath, workspaceDir]) {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  async function runApply(commandName = "apply", overrides = {}) {
    const command = api._commands.find((entry) => entry.name === "plur1bus");
    assert.ok(command, "registered /plur1bus command should exist");
    return command.handler({
      lang: "en",
      args: `obsidian review ${commandName} ${bundleId}`,
      agentId: AGENT_ID,
      workspaceDir,
      workspaceKey: WORKSPACE_KEY,
      senderId: OWNER_USER_ID,
      channel: "telegram",
      accountId: "default",
      sessionKey: `agent:${AGENT_ID}:main`,
      from: `telegram:${OWNER_CHAT_ID}`,
      to: `telegram:${OWNER_CHAT_ID}`,
      config: { workspaceDir },
      getCurrentConversationBinding: () => null,
      userId: OWNER_USER_ID,
      chatId: OWNER_CHAT_ID,
      chatType: "private",
      ...overrides,
    });
  }

  it("marks a successful normal store applied with its real memory id", async () => {
    const result = await runApply();
    const saved = readBundle(vaultPath, bundleId);

    assert.equal(saved.items[0].status, "applied");
    assert.match(saved.items[0].appliedMemoryId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.match(result.text, /Applied: 1/);
    assert.match(result.text, /Memory DB writes: 1/);
  });

  for (const command of ["quickapply", "apply"]) it(command + " excludes review contents from the curation log", async () => {
    await runApply(command);
    assert.equal(readBundle(vaultPath, bundleId).items[0].status, "applied");
    const path = join(workspaceDir, ".adaptive-learning", "curation-log.jsonl");
    if (existsSync(path)) assert.doesNotMatch(readFileSync(path, "utf8"), /Approved Control-Room memory|"text":/);
  });

  it("buttons off retains conflict detection for decisions while suppressing curation text", async t => {
    for (const shutdown of api._shutdownHandlers) await shutdown();
    api = makeApi(baseDbPath, vaultPath);
    api.pluginConfig.review = { morningButtons: false };
    plugin.register(api, { importRouting: async () => routingCapability });
    bundleId = `rb-${randomUUID()}`;
    const options = { agentId: AGENT_ID, workspaceKey: WORKSPACE_KEY, workspaceDir, bundleId, mutationPolicy };
    await prepareReviewBundle({ vaultPath }, {
      ...options,
      proposals: [{ type: "memory_promotion", category: "decision", risk: "low", text: "Private review decision" }],
    });
    updateReviewBundleItems({ vaultPath }, bundleId, "approve", "all", options);
    const lookup = t.mock.method(MemoryDB.prototype, "findMergeCandidate", async () => null);
    await runApply();
    assert.equal(readBundle(vaultPath, bundleId).items[0].status, "applied");
    assert.equal(lookup.mock.callCount(), 1);
    const path = join(workspaceDir, ".adaptive-learning", "curation-log.jsonl");
    if (existsSync(path)) assert.doesNotMatch(readFileSync(path, "utf8"), /Private review decision/);
  });

  it("recovers a committed row after a crash before saving the applied status", async t => {
    const read = () => loadOwnedReviewBundle({ policy: mutationPolicy, bundleId }).items[0];
    const ids = [];
    MemoryDB.prototype.store = async function (entry) {
      ids.push(entry.id);
      assert.equal(read().pendingMemoryId, entry.id);
      await originalStore.call(this, entry);
      throw new Error("simulated crash after commit");
    };
    const crashReply = await runApply();
    assert.match(crashReply.text, /"error":\s*"Memory store failed"/);
    assert.equal(crashReply.text.includes("simulated crash after commit"), false);
    assert.equal(read().status, "approved");
    for (const shutdown of api._shutdownHandlers) await shutdown();
    api = makeApi(baseDbPath, vaultPath);
    plugin.register(api, { importRouting: async () => routingCapability });
    const search = t.mock.method(MemoryDB.prototype, "findSimilar", async () => []);
    const retry = await runApply("quickapply");
    assert.match(retry.text, /Wiederaufgenommen: 1|Recovered: 1/);
    assert.doesNotMatch(retry.text, /gespeichert|entry saved/);
    assert.equal(read().status, "applied", retry.text);
    assert.equal(read().appliedMemoryId, ids[0]);
    assertQueued(ids[0]);
    assert.equal(read().pendingMemoryId, undefined);
    assert.equal(search.mock.callCount(), 0);
    assert.equal(ids.length, 1);
  });

  const read = () => loadOwnedReviewBundle({ policy: mutationPolicy, bundleId });

  it("keeps the lock through a timed out add and late commit, then reads the same ID before checking the source", async () => {
    const gate = Promise.withResolvers();
    const ids = [];
    let settlement;
    MemoryDB.prototype.store = async function (entry) {
      ids.push(entry.id);
      settlement = gate.promise.then(() => originalStore.call(this, entry));
      throw new TimeoutError("MemoryDB.store", 25, settlement);
    };
    try {
      const timedReply = await runApply();
      assert.match(timedReply.text, /"error":\s*"Memory store failed"/);
      const lockReply = await runApply("quickapply");
      assert.match(lockReply.text, /Review lock is currently busy/);
      assert.equal(lockReply.text.includes(".plur1bus-authority"), false);
      assert.equal(read().items[0].pendingMemoryId, ids[0]);
    } finally {
      gate.resolve();
      await settlement;
      await new Promise(resolve => setImmediate(resolve));
    }
    updateOwnedReviewBundle({ policy: mutationPolicy, bundleId, update(record) {
      Object.assign(record.items[0].preconditions, { sourcePath: "gone.md", sourceHash: "old" });
      return record;
    } });
    const recovered = await runApply();
    assert.match(recovered.text, /Applied: 0/);
    assert.match(recovered.text, /Recovered: 1/);
    assert.match(recovered.text, /Memory DB writes: 0/);
    assert.deepEqual(ids, [read().items[0].appliedMemoryId]);
  });

  function assertQueued(id) {
    const file = join(workspaceDir, ".adaptive-learning", "knowledge-pending.json");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).pending.map(row => row.memoryId), [id]);
  }

  it("serializes two bundles and recognizes a repeated main-session import after settlement", async () => {
    const gate = Promise.withResolvers();
    const ids = [];
    let settlement;
    MemoryDB.prototype.store = async function (entry) {
      ids.push(entry.id);
      settlement = gate.promise.then(() => originalStore.call(this, entry));
      throw new TimeoutError("MemoryDB.store", 1, settlement);
    };
    try {
      const timedReply2 = await runApply();
      assert.match(timedReply2.text, /"error":\s*"Memory store failed"/);
      bundleId = `rb-${randomUUID()}`;
      await prepare();
      const lockReply2 = await runApply();
      assert.match(lockReply2.text, /Review lock is currently busy/);
      assert.equal(lockReply2.text.includes(".plur1bus-authority"), false);
    } finally {
      gate.resolve();
      await settlement;
      await new Promise(resolve => setImmediate(resolve));
    }
    await runApply();
    assert.deepEqual(ids, [read().items[0].appliedMemoryId]);
  });

  it("does not interpret a changed storage route as a missing write", async t => {
    await crashAfterStore();
    updateOwnedReviewBundle({ policy: mutationPolicy, bundleId, update(record) {
      record.items[0].pendingWrite.route = "old-generation";
      return record;
    } });
    const lookup = t.mock.method(MemoryDB.prototype, "getById", assert.fail);
    assert.match((await runApply()).text, /route changed/);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(read().items[0].status, "approved");
  });

  for (const recovery of [true, false]) it("U4-4 promoted imports stay out of pending, recovery=" + recovery, async () => {
    if (!recovery) await runApply();
    const id = recovery ? await crashAfterStore() : read().items[0].appliedMemoryId;
    assert.ok(id);
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    try {
      const row = await db.getById(id);
      recordKnowledgePromotion(workspaceDir, recovery ? WORKSPACE_KEY : workspaceDir, AGENT_ID, id, computeContentHash(row));
    } finally {
      await db.shutdown();
    }
    removeKnowledgePending(workspaceDir, [AGENT_ID + ":" + id]);
    if (!recovery) {
      bundleId = `rb-${randomUUID()}`;
      await prepare();
    }
    await runApply();
    assert.equal(read().items[0].appliedMemoryId, id);
    assert.deepEqual(readKnowledgePending(workspaceDir).pending, []);
  });

  async function crashAfterStore() {
    MemoryDB.prototype.store = async function (entry) {
      await originalStore.call(this, entry);
      throw new Error("after commit");
    };
    const crashRes = await runApply();
    assert.match(crashRes.text, /"error":\s*"Memory store failed"/);
    assert.equal(crashRes.text.includes("after commit"), false);
    return read().items[0].pendingMemoryId;
  }

  it("N42-2-1 a pending critical review cannot be bypassed by importing a second bundle", async () => {
    await runApply();
    const id = read().items[0].appliedMemoryId;
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    try {
      await db.init();
      await db.table.update({ where: 'id = "' + id + '"', values: { type: "person", confirmed: 0 } });
      removeKnowledgePending(workspaceDir, [AGENT_ID + ":" + id]);
      bundleId = "rb-" + randomUUID();
      await prepare();
      await runApply();
      assert.equal(read().items[0].appliedMemoryId, id);
      assert.equal((await db.table.query().toArray()).length, 1);
      assert.deepEqual(readKnowledgePending(workspaceDir).pending, []);
    } finally { await db.shutdown(); }
  });

  it("N44-2-2 verify a classified receipt on a new generation without promoting it", async () => {
    await runApply();
    const id = read().items[0].appliedMemoryId;
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    try {
      await db.init();
      await db.table.update({ where: 'id = "' + id + '"', values: { type: "person", confirmed: 0 } });
      removeKnowledgePending(workspaceDir, [AGENT_ID + ":" + id]);
      const file = bindingPath();
      const prior = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...prior, route: "previous" }));
      bundleId = "rb-" + randomUUID();
      await prepare();
      await runApply();
      assert.equal(read().items[0].appliedMemoryId, id);
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), prior);
      assert.equal((await db.table.query().toArray()).length, 1);
      assert.deepEqual(readKnowledgePending(workspaceDir).pending, []);
    } finally { await db.shutdown(); }
  });

  for (const [type, changed] of [["fakt", false], ["note", false], ["person", false], ["fakt", true]]) {
    it("N41-2-1 recover a classified insert without rewriting it, type=" + type + " changed=" + changed, async () => {
      const id = await crashAfterStore();
      const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
      try {
        await db.init();
        await db.table.update({ where: `id = "${id}"`, values: { type, ...(changed ? { text: "Revised" } : {}) } });
        removeKnowledgePending(workspaceDir, [AGENT_ID + ":" + id]);
        const reply = await runApply();
        const item = read().items[0];
        if (changed) {
          assert.match(reply.text, /Review write changed/);
          assert.equal(item.pendingMemoryId, id);
        } else {
          assert.equal(item.appliedMemoryId, id);
          assert.equal(item.status, "applied");
          assert.equal((await db.getById(id)).type, type);
          if (type === "person") assert.deepEqual(readKnowledgePending(workspaceDir).pending, []);
        }
      } finally { await db.shutdown(); }
    });
  }

  for (const deletion of ["deleted", "invalidated"]) it("blocks " + deletion + " receipts on recovery", async () => {
    const id = await crashAfterStore();
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    try {
      await db.init();
      if (deletion === "deleted") await db.tombstone(id);
      else await db.table.update({ where: `id = "${id}"`, values: { epistemicStatus: "invalidated" } });
    } finally {
      await db.shutdown();
    }
    await runApply("quickapply");
    assert.equal(read().items[0].status, "blocked");
    assert.equal(read().items[0].blockedReason, "tombstone_blocked");
    assert.ok(!read().items[0].appliedMemoryId);
  });

  it("a final rejection waits for a successful receipt read and cannot undo a commit", async t => {
    const id = await crashAfterStore();
    // With no outstanding promotion, a read alone can settle the receipt.
    updateOwnedReviewBundle({ policy: mutationPolicy, bundleId, update(record) {
      record.items[0].pendingWrite.promotion = null;
      return record;
    } });
    const itemId = read().items[0].id;
    const reject = () => runApply("reject", { args: `obsidian review reject ${bundleId} ${itemId}` });
    const lookup = t.mock.method(MemoryDB.prototype, "getById", async () => { throw new Error("read unavailable"); });
    assert.match((await reject()).text, /read unavailable/);
    assert.equal(read().items[0].pendingMemoryId, id);
    assert.equal(read().bundle.status, "pending_user_review");
    lookup.mock.restore();
    assert.match((await reject()).text, /Changed: 0[\s\S]*Already stored: 1/);
    assert.equal(read().items[0].status, "applied");
    assert.equal(read().items[0].appliedMemoryId, id);
  });

  it("U3-2 dashboard expiry leaves a committed row with pending promotion for authorized recovery", async t => {
    const id = await crashAfterStore();
    updateOwnedReviewBundle({ policy: mutationPolicy, bundleId, update(record) {
      record.bundle.createdAt = "2020-01-01T00:00:00Z";
      return record;
    } });
    for (const shutdown of api._shutdownHandlers) await shutdown();
    api = makeApi(baseDbPath, vaultPath);
    Object.assign(api.pluginConfig.obsidianBridge, { enabled: true, watch: true });
    plugin.register(api, { importRouting: async () => routingCapability });
    MemoryDB.prototype.store = originalStore;
    const store = t.mock.method(MemoryDB.prototype, "store", assert.fail);
    const lookup = t.mock.method(MemoryDB.prototype, "getById", async () => { throw new Error("unavailable"); });
    await api.bridge.rebuildDashboards({ lancedbRecords: [] });
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(read().bundle.status, "pending_user_review");
    assert.equal(read().items[0].pendingMemoryId, id);
    lookup.mock.restore();
    const policy = createWorkspacePolicyStore({ stateRoot: baseDbPath });
    const owner = { agentId: AGENT_ID, workspaceIdentity: mutationPolicy.workspaceIdentity, actorId: OWNER_USER_ID };
    const getById = MemoryDB.prototype.getById;
    const pause = t.mock.method(MemoryDB.prototype, "getById", async function (key) {
      const row = await getById.call(this, key);
      await policy.set({ ...owner, enabled: false, expectedRevision: 0 });
      return row;
    });
    await api.bridge.rebuildDashboards({ lancedbRecords: [] });
    pause.mock.restore();
    assert.equal(read().bundle.status, "pending_user_review");
    assert.equal(existsSync(join(workspaceDir, ".adaptive-learning", "knowledge-pending.json")), false);
    await policy.set({ ...owner, enabled: true, expectedRevision: 1 });
    await api.bridge.rebuildDashboards({ lancedbRecords: [] });
    assert.equal(read().bundle.status, "pending_user_review");
    assert.equal(read().items[0].pendingMemoryId, id);
    assert.equal(existsSync(join(workspaceDir, ".adaptive-learning", "knowledge-pending.json")), false);
    const reject = await runApply("reject", { args: `obsidian review reject ${bundleId} ${read().items[0].id}` });
    assert.match(reject.text, /review apply/);
    assert.equal(read().items[0].pendingMemoryId, id);
    assert.equal(existsSync(join(workspaceDir, ".adaptive-learning", "knowledge-pending.json")), false);
    assert.match((await runApply()).text, /Recovered: 1/);
    assert.equal(read().items[0].appliedMemoryId, id);
    assert.equal(store.mock.callCount(), 0);
    assertQueued(id);
    assert.equal(existsSync(join(baseDbPath, ".adaptive-learning", "knowledge-pending.json")), false);
  });

  function bindingPath() {
    const dir = join(baseDbPath, ".plur1bus-authority", "imports");
    return join(dir, readdirSync(dir).find(name => name.endsWith(".json")));
  }

  for (const type of ["person", "fakt"]) it("A5 a second bundle settles an open insert which was classified meanwhile, type=" + type, async () => {
    const id = await crashAfterStore();
    MemoryDB.prototype.store = originalStore;
    const first = bundleId;
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    try {
      await db.init();
      await db.table.update({ where: 'id = "' + id + '"', values: { type, confirmed: 0 } });
      removeKnowledgePending(workspaceDir, [AGENT_ID + ":" + id]);
      bundleId = "rb-" + randomUUID();
      await prepare();
      await runApply();
      assert.equal(read().items[0].appliedMemoryId, id);
      assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "complete");
      assert.equal(readKnowledgePending(workspaceDir).pending.length, type === "person" ? 0 : 1);
      bundleId = first;
      await runApply();
      assert.equal(read().items[0].appliedMemoryId, id);
      assert.equal((await db.table.query().toArray()).length, 1);
    } finally { await db.shutdown(); }
  });

  it("A5 a second bundle never stores a row again which was invalidated after its import", async () => {
    await runApply();
    const id = read().items[0].appliedMemoryId;
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    try {
      await db.init();
      await db.table.update({ where: 'id = "' + id + '"', values: { epistemicStatus: "invalidated" } });
      bundleId = "rb-" + randomUUID();
      await prepare();
      await runApply();
      assert.equal(read().items[0].status, "blocked");
      assert.equal(read().items[0].blockedReason, "tombstone_blocked");
      assert.equal(await db.table.countRows(), 1);
    } finally { await db.shutdown(); }
  });

  it("U2-9 verifies a completed UUID on the new route before refreshing its binding", async () => {
    await runApply();
    const id = read().items[0].appliedMemoryId;
    const file = bindingPath();
    const prior = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(prior.status, "complete");
    writeFileSync(file, JSON.stringify({ ...prior, route: "previous" }));
    bundleId = "rb-" + randomUUID();
    await prepare();
    await runApply();
    assert.equal(read().items[0].appliedMemoryId, id);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), prior);
  });

  it("V2-6: a proven absence does not bind a new transaction to the old route", async () => {
    MemoryDB.prototype.store = async () => { throw new Error("interrupted"); };
    await runApply();
    const item = read().items[0];
    await runApply("reject", { args: `obsidian review reject ${bundleId} ${item.id}` });
    const file = bindingPath();
    const prior = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(prior.status, "absent");
    writeFileSync(file, JSON.stringify({ ...prior, route: "previous" }));
    MemoryDB.prototype.store = originalStore;
    bundleId = "rb-" + randomUUID();
    await prepare();
    assert.match((await runApply()).text, /Applied: 1/);
  });

  for (const phase of ["before", "after", "N43-2-1", "N42-2-2", "N42-2-2 intent", "N42-2-2 person", "conflict", "foreign", "U2-1", "U2-2", "U2-4", "A5 hidden", "A1 before", "A1 after", "A1 wording before", "A1 wording after", "A1 settled"]) it("U5-4 U5-5 recovers a verified merge, interruption: " + phase, async t => {
    const home = process.env.OPENCLAW_HOME;
    process.env.OPENCLAW_HOME = baseDbPath;
    t.after(() => { if (home === undefined) delete process.env.OPENCLAW_HOME; else process.env.OPENCLAW_HOME = home; });
    for (const shutdown of api._shutdownHandlers) await shutdown();
    api = makeApi(baseDbPath, vaultPath);
    Object.assign(api.pluginConfig.obsidianBridge, { enabled: true, watch: true });
    api.pluginConfig.merging = { enabled: true, autoApply: true, policy: "semantic" };
    api.pluginConfig.security.allowedChatIds = [OWNER_USER_ID];
    api.runtime.llm = { complete: assert.fail };
    plugin.register(api, { importRouting: async () => routingCapability });
    const sessionKey = `agent:${AGENT_ID}:telegram:default:direct:${OWNER_USER_ID}`;
    const originalId = randomUUID();
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    const approvedText = "Approved Control-Room memory";
    // The model may keep the stored wording and drop the approved one.
    const wording = phase.startsWith("A1 wording");
    const originalText = approvedText + (wording ? "." : "");
    try {
      await db.store({ id: originalId, storedBy: AGENT_ID, category: "fact", origin: "dm", sessionKey,
        scope: "workspace", workspaceId: `workspace-dir:v1:${realpathSync(workspaceDir)}`, workspaceKey: `workspace-dir:v1:${realpathSync(workspaceDir)}`,
        sensitivity: "banal", sensitivitySource: "rules", text: originalText, vector: Array(VECTOR_DIM).fill(0.125), status: "active", createdAt: Date.now(), ...(phase === "A5 hidden" && { type: "person", confirmed: true }) });
      const entry = await db.getById(originalId);
      t.mock.method(MemoryDB.prototype, "findSimilar", async () => []);
      const lookup = t.mock.method(MemoryDB.prototype, "findMergeCandidate", async () => ({ entry, score: 0.94 }));
      let calls = 0;
      const mergedText = originalText + (wording ? "" : " with supporting details");
      const apply = () => runApply("apply", { sessionKey, chatId: OWNER_USER_ID,
        from: "telegram:" + OWNER_USER_ID, to: "telegram:" + OWNER_USER_ID, runtimeContext: { llm: {
        complete: async () => { calls++; return { text: JSON.stringify({ merge: true, mergedText, reason: "same" }) }; },
      } } });
      const writes = [];
      MemoryDB.prototype.store = async function (row) {
        writes.push(row.id);
        if (phase.endsWith("before") || phase.startsWith("U2")) throw new Error("merge interrupted");
        await originalStore.call(this, row);
        throw new Error("merge interrupted");
      };
      const interrupted = await apply();
      assert.match(interrupted.text, /"error":\s*"Memory store failed"/);
      assert.equal(interrupted.text.includes("merge interrupted"), false);
      assert.equal(lookup.mock.callCount(), 1, "lookup");
      assert.equal(calls, 1, "merge decision");
      const pending = read().items[0];
      assert.equal(pending.pendingMerge.original.id, originalId);
      assert.equal(pending.pendingMerge.replacement.id, pending.pendingMemoryId);
      await runApply("refresh");
      const displayed = readBundle(vaultPath, bundleId).items[0];
      assert.equal(displayed.pendingWrite, undefined);
      assert.equal(displayed.pendingMerge, undefined);
      assert.deepEqual(read().items[0], pending);
      if (phase.startsWith("A1") && phase !== "A1 settled") {
        // The replacement was started under the former policy. The new one
        // must not remove an original which says something else.
        for (const shutdown of api._shutdownHandlers) await shutdown();
        api = makeApi(baseDbPath, vaultPath);
        api.pluginConfig.merging = { enabled: true, autoApply: true };
        api.pluginConfig.security.allowedChatIds = [OWNER_USER_ID];
        api.runtime.llm = { complete: assert.fail };
        plugin.register(api, { importRouting: async () => routingCapability });
        MemoryDB.prototype.store = originalStore;
        const resumed = await apply();
        assert.equal(calls, 1, "no further model decision");
        assert.equal((await db.getById(originalId)).text, originalText);
        if (phase.endsWith("before")) {
          assert.match(resumed.text, /Applied: 1/);
          assert.equal(await db.getById(pending.pendingMemoryId), null);
          assert.equal((await db.getById(read().items[0].appliedMemoryId)).text, approvedText);
        } else {
          assert.match(resumed.text, /review reject/);
          assert.equal((await db.getById(pending.pendingMemoryId)).text, mergedText);
          await runApply("reject", { sessionKey, chatId: OWNER_USER_ID,
            from: "telegram:" + OWNER_USER_ID, to: "telegram:" + OWNER_USER_ID,
            args: `obsidian review reject ${bundleId} ${pending.id}` });
          assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "kept_both");
          assert.ok(await db.getById(originalId));
          assert.ok(await db.getById(pending.pendingMemoryId));
        }
        return;
      }
      if (phase.startsWith("U2")) {
        MemoryDB.prototype.store = originalStore;
        if (phase === "U2-4") {
          // Expiry must not discard the only receipt that can resolve a
          // cross-bundle reservation, even when the insert never landed.
          const reservation = readFileSync(bindingPath(), "utf8");
          assert.equal(JSON.parse(reservation).status, "pending");
          updateOwnedReviewBundle({ policy: mutationPolicy, bundleId, update(record) {
            record.bundle.createdAt = "2020-01-01T00:00:00Z";
            return record;
          } });
          // V3-2: a failed existence probe must not count as a missing reservation.
          const { default: fs } = await import("node:fs");
          const { syncBuiltinESMExports } = await import("node:module");
          const file = bindingPath(), files = [file, realpathSync(file)];
          const exists = fs.existsSync, readFile = fs.readFileSync;
          const probe = t.mock.method(fs, "existsSync", path => !files.includes(path) && exists(path));
          const denied = t.mock.method(fs, "readFileSync", (path, ...args) => {
            if (files.includes(path)) throw Object.assign(new Error("denied"), { code: "EACCES" });
            return readFile(path, ...args);
          });
          syncBuiltinESMExports();
          try {
            await api.bridge.rebuildDashboards({ lancedbRecords: [] });
            assert.deepEqual(read().items[0], pending);
            await apply();
            assert.deepEqual(read().items[0], pending);
            assert.equal(await db.table.countRows(), 1);
          } finally {
            probe.mock.restore();
            denied.mock.restore();
            syncBuiltinESMExports();
          }
          await api.bridge.rebuildDashboards({ lancedbRecords: [] });
          assert.equal(readFileSync(bindingPath(), "utf8"), reservation);
          assert.equal(read().bundle.status, "pending_user_review");
          assert.equal(read().items[0].pendingMemoryId, pending.pendingMemoryId);
          const first = bundleId;
          bundleId = "rb-" + randomUUID();
          await prepare();
          assert.match((await apply()).text, /merge pending/);
          assert.equal(await db.table.countRows(), 1);
          bundleId = first;
          assert.match((await apply()).text, /Applied: 1/);
          assert.equal(await db.table.countRows(), 1);
          return;
        }
        if (phase === "U2-1") {
          const dir = join(baseDbPath, "_sensitivity");
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, "verdicts.jsonl"), JSON.stringify({ id: originalId, sensitivity: "confidential" }) + "\n");
          for (const shutdown of api._shutdownHandlers) await shutdown();
          api = makeApi(baseDbPath, vaultPath);
          api.pluginConfig.merging = { enabled: true, autoApply: true, policy: "semantic" };
          api.pluginConfig.security.allowedChatIds = [OWNER_USER_ID];
          api.runtime.llm = { complete: assert.fail };
          plugin.register(api, { importRouting: async () => routingCapability });
          // N16-2-2: stale lower-sensitivity prepared merge is discarded and re-evaluated with confidential sensitivity
          assert.match((await apply()).text, /Applied: 1/);
          assert.equal(calls, 2, "stale banal prepared merge was discarded instead of reused");
          const stored = await db.getById(read().items[0].appliedMemoryId);
          assert.equal(stored?.sensitivity, "confidential");
          assert.equal(read().items[0].pendingMerge, undefined);
          assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "complete");
          return;
        } else {
          const { appendTombstoneToRegistry, buildTombstone } = await import("../lib/tombstone.js");
          appendTombstoneToRegistry(baseDbPath, AGENT_ID, buildTombstone({ agentId: AGENT_ID,
            card: { ...pending.pendingMerge.original, id: randomUUID(), text: originalText } }));
          await apply();
          assert.equal(read().items[0].blockedReason, "tombstone_blocked");
          assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "absent");
        }
        assert.equal(await db.getById(pending.pendingMemoryId), null);
        assert.ok(await db.getById(originalId));
        return;
      }
      if (phase === "before") {
        MemoryDB.prototype.store = originalStore;
        assert.match((await apply()).text, /Applied: 1/);
        assert.equal(lookup.mock.callCount(), 1);
        assert.equal(calls, 1);
        assert.equal(await db.getById(originalId), null);
        assertQueued(pending.pendingMemoryId);
        return;
      }
      const update = text => db.table.update({ where: `id = "${pending.pendingMemoryId}"`, values: { text } });
      if (phase.startsWith("N42-2-2")) {
        const setType = type => db.table.update({ where: 'id = "' + pending.pendingMemoryId + '"', values: { type } });
        await setType("fakt");
        assert.match((await apply()).text, /stale merge candidate/);
        assert.ok(await db.getById(originalId));
        await setType("memory");
      }
      await update("changed");
      assert.match((await apply()).text, /verification failed/);
      assert.ok(await db.getById(originalId));
      await update(mergedText);
      const changeOriginal = text => db.table.update({ where: `id = "${originalId}"`, values: { text } });
      if (phase === "foreign") await db.delete(originalId);
      else if (phase === "N43-2-1") await db.table.update({
        where: 'id = "' + pending.pendingMemoryId + '"', values: { type: "fakt" },
      });
      else await changeOriginal("changed");
      const conflict = await apply();
      assert.match(conflict.text, /stale merge candidate/);
      const reject = `/plur1bus review reject ${bundleId} ${pending.id}`;
      assert.ok(conflict.text.includes(reject), conflict.text);
      for (const sub of ["show", "explain"]) {
        const details = await runApply(sub);
        assert.ok(details.text.includes(reject), details.text);
        assert.doesNotMatch(details.text, /review (?:quickapply|apply) /);
      }
      if (phase === "conflict" || phase === "foreign" || phase === "N43-2-1") {
        const result = await runApply("reject", { sessionKey, chatId: OWNER_USER_ID,
          from: "telegram:" + OWNER_USER_ID, to: "telegram:" + OWNER_USER_ID,
          args: `obsidian review reject ${bundleId} ${pending.id}` });
        assert.match(result.text, /Blocked: 1/);
        assert.match(result.text, /Changed: 1/);
        assert.doesNotMatch(result.text, /No decisions changed/);
        assert.equal(read().items[0].blockedReason, "merge_conflict");
        assert.equal(!!await db.getById(originalId), phase !== "foreign");
        assert.ok(await db.getById(pending.pendingMemoryId));
        const rows = readFileSync(join(baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8")
          .trim().split("\n").map(line => JSON.parse(line));
        for (const action of ["merge_conflict", "reject"]) {
          const events = rows.filter(entry => entry.event === "obsidian.review." + action && entry.bundleId === bundleId);
          assert.equal(events.length, 1);
          const [row] = events;
          if (action === "merge_conflict") {
            assert.equal(row.originalId, originalId);
            assert.equal(row.replacementId, pending.pendingMemoryId);
          }
          assert.deepEqual(row.itemIds, [pending.id]);
          assert.ok(row.actorId && row.actorId !== AGENT_ID, "U2-10");
          assert.equal(row.count, 1);
        }
        assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "kept_both", "U2-8");
        bundleId = "rb-" + randomUUID();
        await prepare();
        await apply();
        assert.equal(read().items[0].appliedMemoryId, pending.pendingMemoryId);
        return;
      }
      await changeOriginal(originalText);
      assert.match((await apply()).text, /Applied: 0[\s\S]*Recovered: 1/);
      assertQueued(pending.pendingMemoryId);
      // A crash between native deletion and audit completion leaves only the intent.
      const file = join(workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
      const lines = readFileSync(file, "utf8").trim().split("\n");
      if (phase.startsWith("N42-2-2")) {
        await db.table.update({ where: 'id = "' + pending.pendingMemoryId + '"',
          values: { type: phase.endsWith("person") ? "person" : "fakt" } });
        removeKnowledgePending(workspaceDir, [AGENT_ID + ":" + pending.pendingMemoryId]);
      }
      if (!phase.startsWith("N42-2-2") || phase.endsWith("intent")) {
        writeFileSync(file, lines.filter(line => JSON.parse(line).event !== "memory.deleted").join("\n") + "\n");
      }
      updateOwnedReviewBundle({ policy: mutationPolicy, bundleId, update(record) {
        record.items[0] = pending;
        record.bundle.status = "pending_user_review";
        record.bundle.createdAt = "2020-01-01T00:00:00Z";
        return record;
      } });
      if (phase === "A5 hidden" || phase === "A1 settled") {
        // Hiding a type later concerns the display, not a finished merge.
        for (const shutdown of api._shutdownHandlers) await shutdown();
        api = makeApi(baseDbPath, vaultPath);
        Object.assign(api.pluginConfig.obsidianBridge, { enabled: true, watch: true });
        if (phase === "A5 hidden") api.pluginConfig.criticalPush = { hideTypes: ["person"] };
        api.pluginConfig.merging = { enabled: true, autoApply: true, policy: phase === "A5 hidden" ? "semantic" : "exact" };
        api.pluginConfig.security.allowedChatIds = [OWNER_USER_ID];
        api.runtime.llm = { complete: assert.fail };
        plugin.register(api, { importRouting: async () => routingCapability });
      }
      const incomplete = readFileSync(file, "utf8");
      await api.bridge.rebuildDashboards({ lancedbRecords: [] });
      assert.equal(readFileSync(file, "utf8"), incomplete);
      assert.equal(read().items[0].pendingMemoryId, pending.pendingMemoryId);
      assert.match((await apply()).text, /Applied: 0[\s\S]*Recovered: 1/);
      assert.equal(calls, 1);
      assert.deepEqual(writes, [read().items[0].appliedMemoryId]);
      assert.equal(await db.getById(originalId), null);
      const audit = readFileSync(join(workspaceDir, ".adaptive-learning", "destructive-ops.jsonl"), "utf8");
      if (!phase.startsWith("N42-2-2") || phase.endsWith("intent")) assert.match(audit, /"recovered":1/);
      if (phase.endsWith("person")) assert.deepEqual(readKnowledgePending(workspaceDir).pending, []);
      assert.equal(audit.trim().split("\n").map(JSON.parse).filter(row => row.memoryId === originalId).length, 1);
    } finally {
      await db.shutdown();
    }
  });

  it("keeps an approved bundle item unapplied and reports a real store failure", async () => {
    MemoryDB.prototype.store = async () => {
      throw new Error("injected Control-Room store failure");
    };

    const result = await runApply();
    const saved = readBundle(vaultPath, bundleId);

    assert.equal(saved.items[0].status, "approved", "failed memory writes must remain retryable");
    assert.match(result.text, /"error":\s*"Memory store failed"/);
    assert.equal(result.text.includes("injected Control-Room store failure"), false);
    const pending = read().items[0].pendingMemoryId;
    MemoryDB.prototype.store = originalStore;
    assert.match((await runApply()).text, /Applied: 1/);
    assert.equal(read().items[0].appliedMemoryId, pending);
  });

  it("N15-2-3 discards a stale prepared merge when the original disappeared before insert and completes cleanly", async t => {
    const home = process.env.OPENCLAW_HOME;
    process.env.OPENCLAW_HOME = baseDbPath;
    t.after(() => { if (home === undefined) delete process.env.OPENCLAW_HOME; else process.env.OPENCLAW_HOME = home; });
    for (const shutdown of api._shutdownHandlers) await shutdown();
    api = makeApi(baseDbPath, vaultPath);
    Object.assign(api.pluginConfig.obsidianBridge, { enabled: true, watch: true });
    api.pluginConfig.merging = { enabled: true, autoApply: true, policy: "semantic" };
    api.pluginConfig.security.allowedChatIds = [OWNER_USER_ID];
    api.runtime.llm = { complete: assert.fail };
    plugin.register(api, { importRouting: async () => routingCapability });
    const sessionKey = `agent:${AGENT_ID}:telegram:default:direct:${OWNER_USER_ID}`;
    const originalId = randomUUID();
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    const originalText = "Approved Control-Room memory";
    try {
      await db.store({
        id: originalId, storedBy: AGENT_ID, category: "fact", origin: "dm", sessionKey,
        scope: "workspace", workspaceId: `workspace-dir:v1:${realpathSync(workspaceDir)}`, workspaceKey: `workspace-dir:v1:${realpathSync(workspaceDir)}`,
        sensitivity: "banal", sensitivitySource: "rules", text: originalText, vector: Array(VECTOR_DIM).fill(0.125), status: "active", createdAt: Date.now(),
      });
      const entry = await db.getById(originalId);
      t.mock.method(MemoryDB.prototype, "findSimilar", async () => []);
      let candidate = { entry, score: 0.94 };
      t.mock.method(MemoryDB.prototype, "findMergeCandidate", async () => candidate);
      const apply = () => runApply("apply", {
        sessionKey, chatId: OWNER_USER_ID,
        from: "telegram:" + OWNER_USER_ID, to: "telegram:" + OWNER_USER_ID,
        runtimeContext: { llm: { complete: async () => ({ text: JSON.stringify({ merge: true, mergedText: originalText + " extended", reason: "same" }) }) } },
      });
      MemoryDB.prototype.store = async () => { throw new Error("merge interrupted before insert"); };
      const staleRes = await apply();
      assert.match(staleRes.text, /"error":\s*"Memory store failed"/);
      assert.equal(staleRes.text.includes("merge interrupted before insert"), false);
      assert.equal(read().items[0].pendingMerge.original.id, originalId);

      // Original disappears before retry; prepared replacement never existed.
      await db.delete(originalId);
      candidate = null;
      MemoryDB.prototype.store = originalStore;
      const retried = await apply();
      assert.match(retried.text, /Applied: 1/);
      assert.equal(read().items[0].status, "applied");
      assert.equal(read().items[0].pendingMerge, undefined);
      assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "complete");
    } finally {
      await db.shutdown();
    }
  });

  it("N16-2-2 discards a stale prepared merge when sidecar escalates sensitivity or original changes during embed", async t => {
    const home = process.env.OPENCLAW_HOME;
    process.env.OPENCLAW_HOME = baseDbPath;
    t.after(() => { if (home === undefined) delete process.env.OPENCLAW_HOME; else process.env.OPENCLAW_HOME = home; });
    for (const shutdown of api._shutdownHandlers) await shutdown();
    api = makeApi(baseDbPath, vaultPath);
    Object.assign(api.pluginConfig.obsidianBridge, { enabled: true, watch: true });
    api.pluginConfig.merging = { enabled: true, autoApply: true, policy: "semantic" };
    api.pluginConfig.security.allowedChatIds = [OWNER_USER_ID];
    api.runtime.llm = { complete: assert.fail };
    plugin.register(api, { importRouting: async () => routingCapability });
    const sessionKey = `agent:${AGENT_ID}:telegram:default:direct:${OWNER_USER_ID}`;
    const originalId = randomUUID();
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    const originalText = "Approved Control-Room memory";
    try {
      await db.store({
        id: originalId, storedBy: AGENT_ID, category: "fact", origin: "dm", sessionKey,
        scope: "workspace", workspaceId: `workspace-dir:v1:${realpathSync(workspaceDir)}`, workspaceKey: `workspace-dir:v1:${realpathSync(workspaceDir)}`,
        sensitivity: "personal", sensitivitySource: "rules", text: originalText, vector: Array(VECTOR_DIM).fill(0.125), status: "active", createdAt: Date.now(),
      });
      const entry = await db.getById(originalId);
      t.mock.method(MemoryDB.prototype, "findSimilar", async () => []);
      let candidate = { entry, score: 0.94 };
      t.mock.method(MemoryDB.prototype, "findMergeCandidate", async () => candidate);
      const apply = () => runApply("apply", {
        sessionKey, chatId: OWNER_USER_ID,
        from: "telegram:" + OWNER_USER_ID, to: "telegram:" + OWNER_USER_ID,
        runtimeContext: { llm: { complete: async () => ({ text: JSON.stringify({ merge: true, mergedText: originalText + " extended", reason: "same" }) }) } },
      });
      // First attempt fails before insert, leaving a prepared merge on disk
      MemoryDB.prototype.store = async () => { throw new Error("merge interrupted before insert"); };
      const staleRes = await apply();
      assert.match(staleRes.text, /"error":\s*"Memory store failed"/);
      assert.equal(staleRes.text.includes("merge interrupted before insert"), false);
      assert.equal(read().items[0].pendingMerge.original.id, originalId);

      // Escalate original's sensitivity in the sidecar verdict file before retry
      const verdictDir = join(baseDbPath, "_sensitivity");
      mkdirSync(verdictDir, { recursive: true });
      writeFileSync(join(verdictDir, "verdicts.jsonl"), JSON.stringify({ id: originalId, sensitivity: "confidential", source: "llm", at: Date.now() }) + "\n");
      for (const shutdown of api._shutdownHandlers) await shutdown();
      api = makeApi(baseDbPath, vaultPath);
      Object.assign(api.pluginConfig.obsidianBridge, { enabled: true, watch: true });
      api.pluginConfig.merging = { enabled: true, autoApply: true, policy: "semantic" };
      api.pluginConfig.security.allowedChatIds = [OWNER_USER_ID];
      api.runtime.llm = { complete: assert.fail };
      plugin.register(api, { importRouting: async () => routingCapability });
      candidate = null;
      MemoryDB.prototype.store = originalStore;
      const retried = await apply();
      assert.match(retried.text, /Applied: 1/);
      assert.equal(read().items[0].status, "applied");
      assert.equal(read().items[0].pendingMerge, undefined);
      assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "complete");
      assert.ok(await db.getById(originalId), "original remained intact when stale prepared merge was discarded");
    } finally {
      await db.shutdown();
    }
  });

  it("N17-2-4: stale sensitivity change detected in MemoryDB.store second beforeInsert releases pending merge cleanly", async t => {
    const home = process.env.OPENCLAW_HOME;
    process.env.OPENCLAW_HOME = baseDbPath;
    t.after(() => { if (home === undefined) delete process.env.OPENCLAW_HOME; else process.env.OPENCLAW_HOME = home; });
    for (const shutdown of api._shutdownHandlers) await shutdown();
    api = makeApi(baseDbPath, vaultPath);
    Object.assign(api.pluginConfig.obsidianBridge, { enabled: true, watch: true });
    api.pluginConfig.merging = { enabled: true, autoApply: true, policy: "semantic" };
    api.pluginConfig.security.allowedChatIds = [OWNER_USER_ID];
    api.runtime.llm = { complete: assert.fail };
    plugin.register(api, { importRouting: async () => routingCapability });
    const sessionKey = `agent:${AGENT_ID}:telegram:default:direct:${OWNER_USER_ID}`;
    const originalId = randomUUID();
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    const originalText = "Approved Control-Room memory";
    try {
      await db.store({
        id: originalId, storedBy: AGENT_ID, category: "fact", origin: "dm", sessionKey,
        scope: "workspace", workspaceId: `workspace-dir:v1:${realpathSync(workspaceDir)}`, workspaceKey: `workspace-dir:v1:${realpathSync(workspaceDir)}`,
        sensitivity: "personal", sensitivitySource: "rules", text: originalText, vector: Array(VECTOR_DIM).fill(0.125), status: "active", createdAt: Date.now(),
      });
      const entry = await db.getById(originalId);
      t.mock.method(MemoryDB.prototype, "findSimilar", async () => []);
      let candidate = { entry, score: 0.94 };
      t.mock.method(MemoryDB.prototype, "findMergeCandidate", async () => candidate);
      const apply = () => runApply("apply", {
        sessionKey, chatId: OWNER_USER_ID,
        from: "telegram:" + OWNER_USER_ID, to: "telegram:" + OWNER_USER_ID,
        runtimeContext: { llm: { complete: async () => ({ text: JSON.stringify({ merge: true, mergedText: originalText + " extended", reason: "same" }) }) } },
      });
      let phase = "fail-first-store";
      MemoryDB.prototype.store = async function patchedStore(row, options) {
        if (phase === "fail-first-store") {
          phase = "migration-switching";
          throw new Error("merge interrupted before insert");
        }
        if (phase === "migration-switching") {
          phase = "late-stale-before-insert";
          assert.equal(typeof options?.beforeInsert, "function");
          throw Object.assign(new Error("write refused while switching"), { code: "migration_switching", retryable: true });
        }
        if (phase === "late-stale-before-insert") {
          phase = "normal";
          assert.equal(typeof options?.beforeInsert, "function");
          // Simulate MemoryDB.store's second beforeInsert() throwing stalePrepared after onBeforeStore already fired
          throw Object.assign(new Error("stale merge candidate sensitivity"), { stalePrepared: true });
        }
        return originalStore.call(this, row, options);
      };
      const staleRes = await apply();
      assert.match(staleRes.text, /"error":\s*"Memory store failed"/);
      assert.equal(staleRes.text.includes("merge interrupted before insert"), false);
      assert.equal(read().items[0].pendingMerge.original.id, originalId);
      assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "pending");

      // Pre-insert migration_switching releases the pending import binding to absent so other bundles / expiry are not blocked.
      const blockedBySwitch = await apply();
      assert.match(blockedBySwitch.text, /"error":\s*"Memory store failed"/);
      assert.equal(blockedBySwitch.text.includes("write refused while switching"), false);
      assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "absent");

      // Second retry: late stalePrepared thrown inside MemoryDB.store after writeAttempted=true still yields
      // prepared_merge_stale, releases the pending merge, and falls through to a clean separate store.
      candidate = null;
      const retried = await apply();
      assert.match(retried.text, /Applied: 1/);
      assert.equal(read().items[0].status, "applied");
      assert.equal(read().items[0].pendingMerge, undefined);
      assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "complete");
      assert.ok(await db.getById(originalId), "original remained intact when late beforeInsert flagged stalePrepared");
    } finally {
      await db.shutdown();
    }
  });

  it("N18-2-6: MemoryDB.store tags pre-insert failures with preInsert=true and releases pending merge binding", async t => {
    const home = process.env.OPENCLAW_HOME;
    process.env.OPENCLAW_HOME = baseDbPath;
    t.after(() => { if (home === undefined) delete process.env.OPENCLAW_HOME; else process.env.OPENCLAW_HOME = home; });
    for (const shutdown of api._shutdownHandlers) await shutdown();
    api = makeApi(baseDbPath, vaultPath);
    Object.assign(api.pluginConfig.obsidianBridge, { enabled: true, watch: true });
    api.pluginConfig.merging = { enabled: true, autoApply: true, policy: "semantic" };
    api.pluginConfig.security.allowedChatIds = [OWNER_USER_ID];
    api.runtime.llm = { complete: assert.fail };
    plugin.register(api, { importRouting: async () => routingCapability });
    const sessionKey = `agent:${AGENT_ID}:telegram:default:direct:${OWNER_USER_ID}`;
    const originalId = randomUUID();
    const db = new MemoryDB(join(baseDbPath, AGENT_ID), VECTOR_DIM);
    const originalText = "Approved Control-Room memory";
    try {
      await db.store({
        id: originalId, storedBy: AGENT_ID, category: "fact", origin: "dm", sessionKey,
        scope: "workspace", workspaceId: `workspace-dir:v1:${realpathSync(workspaceDir)}`, workspaceKey: `workspace-dir:v1:${realpathSync(workspaceDir)}`,
        sensitivity: "personal", sensitivitySource: "rules", text: originalText, vector: Array(VECTOR_DIM).fill(0.125), status: "active", createdAt: Date.now(),
      });
      const entry = await db.getById(originalId);
      t.mock.method(MemoryDB.prototype, "findSimilar", async () => []);
      t.mock.method(MemoryDB.prototype, "findMergeCandidate", async () => ({ entry, score: 0.94 }));
      const origPrepare = MemoryDB.prototype._prepareEntryForStore;
      t.after(() => { MemoryDB.prototype._prepareEntryForStore = origPrepare; });
      MemoryDB.prototype._prepareEntryForStore = () => { throw new Error("pre-insert schema validation failed"); };
      const res = await runApply("apply", {
        sessionKey, chatId: OWNER_USER_ID,
        from: "telegram:" + OWNER_USER_ID, to: "telegram:" + OWNER_USER_ID,
        runtimeContext: { llm: { complete: async () => ({ text: JSON.stringify({ merge: true, mergedText: originalText + " extended", reason: "same" }) }) } },
      });
      assert.match(res.text, /"error":\s*"Memory store failed"/);
      assert.equal(res.text.includes("pre-insert schema validation failed"), false);
      assert.equal(JSON.parse(readFileSync(bindingPath(), "utf8")).status, "absent");
    } finally {
      await db.shutdown();
    }
  });

  it("N24-3-1 redacts lock paths and raw fs errors in handleObsidianBridgeCommand while preserving domain errors", async () => {
    const { handleObsidianBridgeCommand } = await import("../lib/obsidian-control-room.js");
    const { lockReviewBundle } = await import("../lib/obsidian-review-authority.js");
    const baseCtx = {
      config: { vaultPath, mode: "apply", allowWrite: true },
      pluginConfig: {
        baseDbPath,
        review: { morningButtons: true },
        security: { allowedUserIds: [OWNER_USER_ID], allowedChatIds: [OWNER_CHAT_ID] },
      },
      baseDbPath,
      vaultConfirmed: true,
      actionConfirmed: true,
      agentId: AGENT_ID,
      workspaceDir,
      memoryCtx: {
        agentId: AGENT_ID,
        workspaceIdentity: `workspace-dir:v1:${realpathSync(workspaceDir)}`,
        workspaceId: WORKSPACE_KEY,
        userId: OWNER_USER_ID,
        chatId: OWNER_CHAT_ID,
        chatKind: "private",
      },
      commandCtx: {
        agentId: AGENT_ID,
        channel: "telegram",
        senderId: OWNER_USER_ID,
        chatId: OWNER_CHAT_ID,
        chatKind: "private",
        from: `telegram:${OWNER_USER_ID}`,
        to: `telegram:${OWNER_USER_ID}`,
      },
    };
    const held = lockReviewBundle(mutationPolicy, bundleId);
    try {
      const lockRes = await handleObsidianBridgeCommand(["review", "approve", bundleId], baseCtx);
      const lockJson = JSON.parse(lockRes.text);
      assert.equal(lockJson.ok, false);
      assert.equal(lockJson.error, "Gerade läuft eine andere Review-Aktion. Bitte gleich noch einmal versuchen.");
      assert.equal(lockRes.text.includes(baseDbPath), false);
      assert.equal(lockRes.text.includes(".plur1bus-authority"), false);
    } finally {
      held.release();
    }

    // Raw fs error with path/syscall reaching outer catch is redacted via describeErrorForLog
    const fsErr = Object.assign(new Error(`EACCES: permission denied, open '${baseDbPath}/secret.json'`), {
      code: "EACCES",
      syscall: "open",
      path: `${baseDbPath}/secret.json`,
    });
    const fsRes = await handleObsidianBridgeCommand(
      ["semantic-discovery", "prepare"],
      { ...baseCtx, semanticConfirmationStore: new Map(), withSemanticScan: async () => { throw fsErr; } },
    );
    const fsJson = JSON.parse(fsRes.text);
    assert.equal(fsJson.ok, false);
    assert.match(fsJson.error, /^Error code=EACCES textLen=\d+ sha=[0-9a-f]{12}$/);
    assert.equal(fsRes.text.includes(baseDbPath), false);

    // Registry lock error reaching outer catch is also redacted without exposing paths
    const regLockRes = await handleObsidianBridgeCommand(
      ["semantic-discovery", "prepare"],
      {
        ...baseCtx,
        semanticConfirmationStore: new Map(),
        withSemanticScan: async () => { throw new Error(`registry lock busy: ${baseDbPath}/.plur1bus-authority/reg.lock`); },
      },
    );
    const regLockJson = JSON.parse(regLockRes.text);
    assert.equal(regLockJson.ok, false);
    assert.equal(regLockJson.error, "Gerade läuft eine andere Review-Aktion. Bitte gleich noch einmal versuchen.");
    assert.equal(regLockRes.text.includes(baseDbPath), false);

    // Intentional domain errors without path/syscall remain intact
    const domainRes = await handleObsidianBridgeCommand(["review", "approve", bundleId, "--items", "bad, ,id"], baseCtx);
    const domainJson = JSON.parse(domainRes.text);
    assert.equal(domainJson.ok, false);
    assert.match(domainJson.error, /--items/i);
  });
});
