import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { refreshAgentLens } from "../engine/runtime/semantic-discovery.js";
import { runConversationReactivationRecall } from "../lib/conversation-reactivation-recall.js";
import { setActiveEmbeddingSpace } from "../lib/embedding-space.js";
import { createStubHost } from "../lib/host-services.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { applySemanticLensToRecall, loadSemanticLensIndex, semanticLensStorage } from "../lib/semantic-lens-index.js";
import { selectEnabledFeatureCronSpecs } from "../lib/setup/feature-cron-plan.js";
import { makeTempDir } from "./helpers/temp-dir.js";

afterEach(() => setActiveEmbeddingSpace(null));

const agentId = "agent-a";
const row = (id, fields = {}) => ({
  id, vector: [1, 0], text: "Orchard irrigation " + id,
  agentId, scope: "agent-private", status: "active", ...fields,
});

function fixture(rows = [row("source"), row("target")]) {
  const baseDbPath = makeTempDir("lens-store-");
  const workspaceDir = makeTempDir("lens-workspace-");
  const requestContext = resolveMemoryRequestContext({ agentId, workspaceDir });
  const storage = semanticLensStorage(baseDbPath, requestContext);
  const db = {
    async *scanActiveBatches() { for (const entry of rows) yield [entry]; },
    async search(vector) {
      return rows.filter(r => r.vector[0] === vector[0]).map(entry => ({ entry, score: 1 }));
    },
  };
  const options = { baseDbPath, workspaceDir, requestContext };
  return { ...options, storage, db, rows,
    refresh: (maxPerRun) => refreshAgentLens({ ...options, db, maxPerRun }),
    load: (extra = {}) => loadSemanticLensIndex({ ...options, ...extra }),
    recall: () => applySemanticLensToRecall([{ entry: rows[0] }], {
      ...options, getMemoryById: id => rows.find(r => r.id === id),
    }),
  };
}

test("private Lens and CRR hydrate the same scoped index and recheck current eligibility", async () => {
  const f = fixture([
    row("source"), row("target"), row("foreign", { agentId: "agent-b" }),
    row("foreign-workspace", { workspaceId: "workspace:v1:other" }),
    row("foreign-owner", { ownerUserId: "user:v1:" + "a".repeat(64) }),
    row("workspace", { scope: "workspace" }), row("unbound", { agentId: "" }),
    row("pending", { type: "person", confirmed: false }), row("conflicted", { status: "conflict" }),
    row("expired", { expiresAt: 1 }), row("archived", { status: "archived" }),
  ]);
  const result = await f.refresh();
  assert.equal(result.processed, 2);
  assert.equal(result.communities, 1);
  assert.equal(existsSync(join(f.workspaceDir, ".plur1bus")), false);
  for (const path of [f.storage.path, f.storage.linksPath]) {
    assert.doesNotMatch(readFileSync(path, "utf8"), /Orchard|foreign|"workspace"|unbound|pending|conflicted|archived|expired|"vector"/);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  assert.equal((await f.recall()).lensMemories[0].entry.id, "target");
  const crr = await runConversationReactivationRecall({
    ...f, agentId, sessionKey: "standalone", prompt: "continue orchard irrigation",
    messageText: "continue orchard irrigation", baseRecallIds: new Set(["source"]),
    baseRecallTopScore: 0, cfg: { enabled: true }, getMemoryById: id => f.rows.find(r => r.id === id),
  });
  assert.deepEqual(crr.additions.map(r => r.id), ["target"]);
  f.rows[1].type = "person";
  assert.deepEqual((await f.recall()).lensMemories, [], "pending review after publication");
  f.rows[1].confirmed = true;
  f.rows[1].agentId = "agent-b";
  assert.deepEqual((await f.recall()).lensMemories, [], "changed ownership after publication");
  assert.equal((await f.refresh()).members, 0);
  assert.ok(!readFileSync(f.storage.linksPath, "utf8").includes("target"));
});

test("bounded runs make progress, invalidate old incoming edges and expire old embedding spaces", async () => {
  const f = fixture([row("first"), row("second"), row("third")]);
  setActiveEmbeddingSpace({ space: "old", switched: false });
  assert.equal((await f.refresh(1)).deferred, 2);
  assert.equal((await f.refresh(1)).deferred, 1);
  assert.equal((await f.refresh(1)).deferred, 0);
  assert.equal((await f.refresh(1)).processed, 0);
  f.rows[2].vector = [0, 1];
  assert.equal((await f.refresh()).members, 2);
  assert.equal(f.load().index.memoryToCommunity.third, undefined);
  assert.equal((await f.refresh()).processed, 2, "replenishes changed neighbour lists once");
  assert.equal((await f.refresh()).processed, 0);
  setActiveEmbeddingSpace({ space: "new", switched: true });
  assert.equal((await f.recall()).reason, "stale_index");
  assert.equal((await f.refresh()).processed, 3);
  assert.equal(f.load().index.embeddingSpace, "new");
});

test("private files cannot be read as another agent or workspace, even after a copy", async () => {
  const f = fixture();
  await f.refresh();
  const body = readFileSync(f.storage.path, "utf8");
  for (const ctx of [
    resolveMemoryRequestContext({ agentId: "agent-b", workspaceDir: f.workspaceDir }),
    resolveMemoryRequestContext({ agentId, workspaceDir: makeTempDir("other-lens-ws-") }),
  ]) {
    const other = semanticLensStorage(f.baseDbPath, ctx);
    assert.notEqual(other.path, f.storage.path);
    writeFileSync(other.path, body);
    assert.equal(f.load({ requestContext: ctx }), null);
  }
  assert.equal(f.load({ requestContext: null }), null);
  assert.equal(loadSemanticLensIndex({ indexPath: f.storage.path }), null);
  const unbound = await applySemanticLensToRecall([{ entry: f.rows[0] }], {
    indexRecord: f.load(), memoryById: { target: f.rows[1] },
  });
  assert.equal(unbound.reason, "missing_index");
});

test("a disputed source cannot trigger an automatic Lens association", async () => {
  const f = fixture();
  await f.refresh();
  f.rows[0].epistemicStatus = "disputed";
  assert.deepEqual((await f.recall()).lensMemories, []);
  assert.equal((await f.refresh()).members, 0);
});

test("legacy hints honor their owner across cache hits and cannot replace a broken private index", async () => {
  const f = fixture();
  const dir = join(f.workspaceDir, ".plur1bus");
  mkdirSync(dir);
  writeFileSync(join(dir, "semantic-lens-index.json"), JSON.stringify({
    version: 1, workspaceId: agentId, communities: {}, memoryToCommunity: {},
  }));
  assert.ok(f.load());
  assert.equal(f.load({ requestContext: resolveMemoryRequestContext({
    agentId: "agent-b", workspaceDir: f.workspaceDir,
  }) }), null);
  const legacy = f.load().path;
  assert.equal((await f.refresh(1)).complete, false);
  assert.ok(existsSync(f.storage.linksPath));
  assert.equal(existsSync(f.storage.path), false);
  assert.equal(f.load().path, legacy);
  assert.equal((await f.refresh(1)).complete, true);
  assert.equal(f.load().path, f.storage.path);
  writeFileSync(f.storage.path, "invalid");
  assert.equal(f.load(), null);
});

test("a linked private directory cannot redirect reads or writes", { skip: process.platform === "win32" ? "requires POSIX directory symlinks" : false }, async () => {
  const f = fixture();
  symlinkSync(f.workspaceDir, f.storage.dir, "dir");
  assert.equal(f.load(), null);
  await assert.rejects(f.refresh(), /Invalid semantic lens directory/);
  assert.equal(existsSync(f.storage.path), false);
});

test("the planner provisions discovery without Obsidian unless both owners opt out", () => {
  const plans = (enabled) => selectEnabledFeatureCronSpecs({
    plugins: { entries: { "memory-lancedb-namespaced": { config: {
      obsidianBridge: { enabled: false }, semanticLens: { enabled },
    } } } },
  }).some(spec => spec.feature === "discover-semantic-links");
  assert.equal(plans(undefined), true);
  assert.equal(plans(false), false);
});

test("Engine.jobs refreshes Lens for Engine.recall with no Obsidian and no existing index", async (t) => {
  const { createEngine } = await import("../engine/create-engine.js");
  const { internalsOf } = await import("../engine/internals.js");
  const baseDbPath = makeTempDir("lens-engine-db-");
  const workspaceDir = makeTempDir("lens-engine-ws-");
  const vaultPath = join(workspaceDir, "forbidden-vault");
  const vector = (x = 0) => [1, x, ...Array(382).fill(0)];
  const embeddings = {
    embed: async () => vector(), embedQuery: async () => vector(), embedPassage: async () => vector(),
    embedBatch: async texts => texts.map(() => vector()), shutdown: async () => {},
  };
  const engine = createEngine(createStubHost({ stateDir: makeTempDir("lens-engine-state-"), workspaceDir: async () => workspaceDir }), {
    baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: true, autoRecallMinScore: 0.999,
    experience: { level: "accurate" }, neo: { enabled: false },
    obsidianBridge: { enabled: false, vaultPath }, gc: { enabled: false },
    semanticLens: { timeoutMs: 2_000 }, conversationReactivationRecall: { enabled: false },
    recall: { maxPromptMemories: 1, semanticCompression: { enabled: false } },
    reranker: { enabled: false }, runtime: { recallTimeoutMs: 10_000 },
  }, { internals: { embeddings } });
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const ids = [randomUUID(), randomUUID()];
  await internalsOf(engine).pool.withWriteDb(agentId, async db => {
    for (const [i, id] of ids.entries()) {
      await db.store({ ...row(id), text: i ? "Orchard irrigation uses drip hoses." : "Orchard irrigation draws water from the northern reservoir at dawn.",
        category: "fact", storedBy: agentId, vector: vector(i * 0.25), createdAt: Date.now() });
    }
  });
  const principal = { agentId, channel: "telegram", accountId: "default", chat: { id: "lens", kind: "direct" }, trust: "proved" };
  const recall = async () => (await engine.recall({ query: "What is the orchard irrigation schedule?", principal,
    agent: { origin: "user", background: false }, signal: AbortSignal.timeout(10_000),
  })).blocks.map(block => block.text).join("\n");
  const initial = await recall();
  assert.match(initial, /northern reservoir/);
  assert.doesNotMatch(initial, /<memory-semantic-lens>|drip hoses/);
  const run = await engine.jobs.run("discover-semantic-links", agentId);
  assert.equal(run.outcome, "completed", run.error?.message || JSON.stringify(run.output));
  assert.equal(existsSync(vaultPath), false);
  assert.equal(existsSync(join(workspaceDir, ".plur1bus", "semantic-lens-index.json")), false);
  assert.match(await recall(), /<memory-semantic-lens>[\s\S]*drip hoses/);
});

test("failed Lens searches log a content-free warning and retry before publication", async () => {
  const f = fixture();
  const warnings = [];
  const search = f.db.search;
  f.db.logger = { warn: line => warnings.push(line) };
  f.db.search = async () => { throw new Error("private orchard text"); };
  const failed = await f.refresh();
  assert.equal(failed.errors, 2);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /semantic-lens.search/);
  assert.doesNotMatch(warnings.join(" "), /private|orchard/);
  assert.equal(existsSync(f.storage.path), false);
  f.db.search = search;
  assert.equal((await f.refresh()).processed, 2);
  assert.equal(f.load().path, f.storage.path);
});
