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
});
