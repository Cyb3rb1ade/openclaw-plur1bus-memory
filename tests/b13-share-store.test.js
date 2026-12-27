import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { shareCard } from "../lib/telegram-commands/memory-edit.js";

const source = Object.freeze({
  id: "11111111-1111-4111-8111-111111111111", text: "shareable fact", summary: "fact",
  scope: "agent-private", agentId: "agent-a", storedBy: "agent-a", status: "active",
  category: "note", type: "fact", origin: "dm", importance: 0.5, createdAt: 1,
  expiresAt: 0, vector: [0.1, 0.2, 0.3, 0.4],
});

function targetDb(rows = []) {
  const fields = ["id", "text", "vector", "agentId", "workspaceId"].map((name) => ({ name, type: { name: name === "vector" ? "fixed" : "utf8" } }));
  return {
    vectorDim: 4, rows, table: {
      async schema() { return { fields }; },
      async addColumns(columns) { for (const column of columns) fields.push({ name: column.name, type: column.type }); },
      query() { return { where: () => ({ limit: () => ({ toArray: async () => rows.filter((row) => row.shareIdempotencyKey) }) }) }; },
    },
    async init() {}, async refreshSchemaFields() {},
    async getById(id) { return rows.find((row) => row.id === id) || null; },
    async store(row) { rows.push(row); },
  };
}

describe("B13 shared-copy storage", () => {
  it("stores one complete workspace copy for parallel identical promotions", async () => {
    const rows = []; const target = targetDb(rows); let sourceLeases = 0;
    const privatePool = { async withWriteDb(agent, fn) { sourceLeases++; assert.equal(agent, "agent-a"); return fn({ init: async () => {}, getById: async () => source }); } };
    const sharedPool = { async withWorkspaceDb(ctx, fn) { assert.equal(ctx.workspaceIdentity, "workspace-a"); return fn(target); } };
    const embeddings = { async embed(text, ctx) { assert.equal(text, source.text); assert.deepEqual(ctx, { agentId: "agent-a" }); return [0.25, 0.5, 0.75, 1]; } };
    const opts = { ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" }, targetScope: "workspace" };
    const results = await Promise.all([shareCard(privatePool, sharedPool, embeddings, "agent-a", source.id, opts), shareCard(privatePool, sharedPool, embeddings, "agent-a", source.id, opts)]);
    assert.equal(new Set(results.map((result) => result.sharedId)).size, 1);
    assert.equal(rows.length, 1); assert.deepEqual(rows[0].vector, [0.25, 0.5, 0.75, 1]);
    assert.equal(rows[0].scope, "workspace"); assert.equal(rows[0].agentId, "agent-a");
    assert.equal(rows[0].workspaceId, "workspace-a"); assert.equal(rows[0].workspaceKey, "workspace-a");
    assert.equal(rows[0].ownerUserId, ""); assert.equal(rows[0].sourceMemoryId, source.id);
    assert.equal(rows[0].sourceAgentId, "agent-a"); assert.ok(rows[0].shareIdempotencyKey); assert.equal(sourceLeases, 2);
  });

  it("embeds like the source row and labels the copy with the mode of its new vector (7.20.10)", async () => {
    const cases = [
      { mode: "clean-v1", text: "[räuspert sich] Ähm, Bernd mag Tee.", embedded: "Bernd mag Tee.", label: "clean-v1" },
      { mode: "raw", text: "Ähm, Bernd mag Tee.", embedded: "Ähm, Bernd mag Tee.", label: "raw" },
      { mode: undefined, text: "Ähm, Bernd mag Tee.", embedded: "Ähm, Bernd mag Tee.", label: "raw" },
    ];
    for (const c of cases) {
      const row = { ...source, text: c.text, ...(c.mode ? { embeddingTextMode: c.mode } : {}) };
      const rows = []; const target = targetDb(rows); const seen = [];
      const privatePool = { async withWriteDb(_agent, fn) { return fn({ init: async () => {}, getById: async () => row }); } };
      const sharedPool = { async withWorkspaceDb(_ctx, fn) { return fn(target); } };
      const result = await shareCard(privatePool, sharedPool, { embed: async (text) => { seen.push(text); return [0.25, 0.5, 0.75, 1]; } }, "agent-a", source.id, { targetScope: "workspace", ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" } });
      assert.equal(result.ok, true, String(c.mode));
      assert.deepEqual(seen, [c.embedded], String(c.mode));
      assert.equal(rows[0].embeddingTextMode, c.label, String(c.mode));
      assert.equal(rows[0].text, c.text, "stored text stays verbatim");
    }
  });

  it("stores an owner-bound user copy in the user pool", async () => {
    const rows = []; const target = targetDb(rows);
    const privatePool = { async withWriteDb(_agent, fn) { return fn({ init: async () => {}, getById: async () => source }); } };
    const sharedPool = { async withUserDb(ctx, fn) { assert.equal(ctx.userPrincipal, "user-a"); return fn(target); } };
    const result = await shareCard(privatePool, sharedPool, { embed: async () => [0.25, 0.5, 0.75, 1] }, "agent-a", source.id, { targetScope: "user", ctx: { agentId: "agent-a", userPrincipal: "user-a" } });
    assert.equal(result.ok, true); assert.equal(rows[0].scope, "user"); assert.equal(rows[0].agentId, "agent-a");
    assert.equal(rows[0].workspaceId, ""); assert.equal(rows[0].workspaceKey, ""); assert.equal(rows[0].ownerUserId, "user-a");
  });

  it("aborts before target lease when the authoritative source changes after embedding", async () => {
    const before = { ...source, text: "before edit" };
    const after = { ...source, text: "after edit" };
    let reads = 0; let embedded = 0; let targetLeases = 0;
    const privatePool = { async withWriteDb(_agent, fn) { return fn({ init: async () => {}, getById: async () => (++reads === 1 ? before : after) }); } };
    const sharedPool = { async withWorkspaceDb() { targetLeases++; throw new Error("must not lease target"); } };
    const result = await shareCard(privatePool, sharedPool, { embed: async () => { embedded++; return [0.25, 0.5, 0.75, 1]; } }, "agent-a", source.id, { targetScope: "workspace", ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" } });
    assert.equal(result.ok, false); assert.equal(result.error, "share.source_changed");
    assert.equal(embedded, 1); assert.equal(targetLeases, 0);
  });

  it("rejects conflicting source ownership aliases before embedding", async () => {
    let embedded = 0; let targetLeases = 0;
    const privatePool = { async withWriteDb(_agent, fn) { return fn({ init: async () => {}, getById: async () => ({ ...source, agentId: "agent-b", storedBy: "agent-a" }) }); } };
    const sharedPool = { async withWorkspaceDb() { targetLeases++; } };
    const result = await shareCard(privatePool, sharedPool, { embed: async () => { embedded++; return [0.25, 0.5, 0.75, 1]; } }, "agent-a", source.id, { targetScope: "workspace", ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" } });
    assert.equal(result.ok, false); assert.equal(result.error, "share.source_owner_conflict");
    assert.equal(embedded, 0); assert.equal(targetLeases, 0);
  });
  it("does not carry the source row's contextual header across the share boundary", async () => {
    const withHeader = { ...source, embeddingTextMode: "clean-v2-contextual", embeddingContextHeader: "Vorher: private Nachricht", embeddingContextVersion: 1n };
    const rows = []; const target = targetDb(rows);
    const privatePool = { async withWriteDb(agent, fn) { return fn({ init: async () => {}, getById: async () => withHeader }); } };
    const sharedPool = { async withWorkspaceDb(ctx, fn) { return fn(target); } };
    const embeddings = { async embed() { return [0.25, 0.5, 0.75, 1]; } };
    const result = await shareCard(privatePool, sharedPool, embeddings, "agent-a", source.id, { targetScope: "workspace", ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" } });
    assert.equal(result.ok, true);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].embeddingContextHeader, "");
    assert.equal(rows[0].embeddingContextVersion, 0);
  });

  it("N18-2-5: supports BigInt expiresAt/neverForget=0n and protects neverForget=1n", async () => {
    const bigintOk = { ...source, expiresAt: 0n, neverForget: 0n };
    const rows = []; const target = targetDb(rows);
    const privatePool = { async withWriteDb(_agent, fn) { return fn({ init: async () => {}, getById: async () => bigintOk }); } };
    const sharedPool = { async withWorkspaceDb(_ctx, fn) { return fn(target); } };
    const embeddings = { async embed() { return [0.25, 0.5, 0.75, 1]; } };
    const okRes = await shareCard(privatePool, sharedPool, embeddings, "agent-a", source.id, {
      targetScope: "workspace", ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" },
    });
    assert.equal(okRes.ok, true);
    assert.equal(rows.length, 1);

    const protectedBigInt = { ...source, expiresAt: BigInt(Date.now() + 60_000), neverForget: 1n };
    const privateProtected = { async withWriteDb(_agent, fn) { return fn({ init: async () => {}, getById: async () => protectedBigInt }); } };
    const deniedRes = await shareCard(privateProtected, sharedPool, embeddings, "agent-a", source.id, {
      targetScope: "workspace", ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" },
    });
    assert.equal(deniedRes.ok, false);
    assert.equal(deniedRes.code, "approval-required");
    assert.match(deniedRes.error, /neverForget/);
  });

  it("N19-2-7 maps second drift check SHARE_SOURCE_CHANGED to conflict instead of storage", async () => {
    let reads = 0;
    const warnings = [];
    const rows = [];
    const target = targetDb(rows);
    const privatePool = {
      async withWriteDb(_agent, fn) {
        return fn({
          init: async () => {},
          getById: async () => {
            reads += 1;
            return reads >= 3 ? { ...source, text: "edited during target embed" } : source;
          },
        });
      },
    };
    const sharedPool = { async withWorkspaceDb(_ctx, fn) { return fn(target); } };
    const embeddings = { async embed() { return [0.25, 0.5, 0.75, 1]; } };
    const res = await shareCard(privatePool, sharedPool, embeddings, "agent-a", source.id, {
      targetScope: "workspace",
      ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" },
      logger: { warn: (m) => warnings.push(String(m)), error: (m) => warnings.push(String(m)) },
    });
    assert.deepEqual(res, { ok: false, error: "share.source_changed", code: "conflict" });
    assert.equal(rows.length, 0);
    assert.equal(warnings.length, 0);
  });
});

it("N50-2-5 accepts an empty legacy status on both source reads", async () => {
  const target = targetDb();
  const privatePool = { withWriteDb: (_, fn) => fn({ init: async () => {}, getById: async () => ({ ...source, status: "" }) }) };
  const sharedPool = { withWorkspaceDb: (_, fn) => fn(target) };
  const result = await shareCard(privatePool, sharedPool, { embed: async () => source.vector }, "agent-a", source.id,
    { targetScope: "workspace", ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" } });
  assert.equal(result.ok, true);
  assert.equal(target.rows.length, 1);
});

for (const stage of ["embed", "insert"]) it("N51-2-8 expiry during " + stage + " stops sharing", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const target = targetDb();
  const store = target.store.bind(target);
  target.store = async (copy, opts) => {
    if (stage === "insert") t.mock.timers.tick(3000);
    opts?.beforeInsert?.();
    await store(copy);
  };
  const card = { ...source, expiresAt: 3000 };
  const privatePool = { withWriteDb: (_, fn) => fn({ init: async () => {}, getById: async () => card }) };
  const sharedPool = { withWorkspaceDb: (_, fn) => fn(target) };
  const result = await shareCard(privatePool, sharedPool, { identityProviders: new Map(), embed: async () => {
    if (stage === "embed") t.mock.timers.tick(3000);
    return source.vector;
  } }, "agent-a", source.id, { targetScope: "workspace", ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" } });
  assert.equal(result.ok, false);
  assert.equal(target.rows.length, 0);
});

it("N52-2-8 pending reminders are not shareable cards", async () => {
  const target = targetDb();
  const privatePool = { withWriteDb: (_, fn) => fn({ init: async () => {}, getById: async () => ({
    ...source, memoryKind: "reminder", reminderStatus: "pending",
  }) }) };
  const sharedPool = { withWorkspaceDb: (_, fn) => fn(target) };
  const result = await shareCard(privatePool, sharedPool, { embed: async () => source.vector }, "agent-a", source.id,
    { allowSensitiveShare: true, ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" } });
  assert.equal(result.ok, false);
  assert.equal(target.rows.length, 0);
});

it("N52-2-3 a concurrent correction waits through the target schema lookup and copy", async () => {
  const { withMemoryWriteLock } = await import("../lib/memory-write-lock.js");
  const target = targetDb();
  const schema = target.table.schema;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  target.table.schema = async () => { entered.resolve(); await finish.promise; return schema(); };
  const events = [];
  const store = target.store.bind(target);
  target.store = async copy => { events.push("copy"); await store(copy); };
  const key = "test:" + source.id;
  const privatePool = { withWriteDb: (_, fn) => fn({ init: async () => {}, getById: async () => source, writeKey: () => key }) };
  const sharedPool = { withWorkspaceDb: (_, fn) => fn(target) };
  const sharing = shareCard(privatePool, sharedPool, { embed: async () => source.vector }, "agent-a", source.id,
    { ctx: { agentId: "agent-a", workspaceIdentity: "workspace-a" } });
  await entered.promise;
  const correction = withMemoryWriteLock([key], async () => events.push("correct"));
  finish.resolve();
  await Promise.all([sharing, correction]);
  assert.deepEqual(events, ["copy", "correct"]);
});
