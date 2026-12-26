/**
 * tests/engine-memory-import.test.js — contract 1.11.0 `Engine.memory.import`.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { importCardId } from "../engine/memory-ops/import-id.js";
import { importLedgerPath } from "../engine/memory-ops/import-ledger.js";
import { IMPORT_CARD_BATCH_LIMIT } from "../engine/memory-ops/import.js";
import { selectCandidatesForGc } from "../lib/garbage-collector.js";
import { appendTombstoneToRegistry, buildTombstone } from "../lib/tombstone.js";

function freshBaseDbPath(prefix) {
  return join(makeTempDir(`${prefix}root-`), "lancedb-namespaced");
}

const config = (baseDbPath) => ({
  baseDbPath,
  reranker: { enabled: false },
  embedding: { provider: "local-transformers", local: { dimensions: 384 } },
  autoCapture: false, autoRecall: true,
  neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
  merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
  temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
  runtime: { recallTimeoutMs: 10_000 },
  duplicateThreshold: 1.01,
});

function flatEmbedder() {
  const vector = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
  const one = async () => vector();
  return { embed: one, embedQuery: one, embedPassage: one, embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} };
}

function principalFor(agentId) {
  return { agentId, workspace: "workspace:v1:main", channel: "telegram", accountId: "default", chat: { id: "c1", kind: "direct" }, trust: "proved" };
}

function principalForDestructive(agentId) {
  return { agentId, channel: "telegram", accountId: "default", chat: { id: "c1", kind: "direct" }, trust: "proved" };
}

function stubHostForDestructiveOps(stateDir) {
  return createStubHost({
    stateDir,
    workspaceDir: async (agentId) => {
      const dir = join(stateDir, "workspaces", agentId);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
  });
}

const systemAgent = { origin: "system", background: false };
const userAgent = { origin: "user", background: false };

const FIXTURE = "SECRET_IMPORT_FIXTURE_TOKEN_7F3A";

function importReq(agentId, cards, extra = {}) {
  return { agentId, principal: principalFor(agentId), cards, ...extra };
}

function card(key, text, extra = {}) {
  return { idempotencyKey: key, text, provenance: "imported", ...extra };
}

describe("importCardId", () => {
  it("is a store UUID, stable, and differs across agent or key", () => {
    const a = importCardId("agent-a", "k1");
    const b = importCardId("agent-a", "k1");
    const c = importCardId("agent-a", "k2");
    const d = importCardId("agent-b", "k1");
    assert.equal(a, b);
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(a, c);
    assert.notEqual(a, d);
    assert.equal(a, "91f6610d-fadf-5fb6-99ca-87211285d436");
  });
});

describe("Engine.memory.import", () => {
  it("creates a card, list/show find it, createdAt is kept, origin is internal", async () => {
    const baseDbPath = freshBaseDbPath("imp-create-");
    const logs = [];
    const logger = { info(m) { logs.push(String(m)); }, warn(m) { logs.push(String(m)); }, error(m) { logs.push(String(m)); }, debug(m) { logs.push(String(m)); } };
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-create-state-"), logger }),
      config(baseDbPath),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const createdAt = 1_700_000_000_000;
    const sourceRef = `hermes:MEMORY.md#${"x".repeat(600)}`;
    const result = await engine.memory.import(
      importReq(agentId, [card("k1", `The spare key lives under the third flowerpot. ${FIXTURE}`, { createdAt, sourceRef, kind: "knowledge" })]),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(result.created, 1);
    assert.equal(result.matchedExisting, 0);
    assert.equal(result.rejected, 0);
    assert.equal(result.cards[0].outcome, "created");
    assert.equal(result.cards[0].id, importCardId(agentId, "k1"));
    const dumped = JSON.stringify(result);
    assert.equal(dumped.includes(FIXTURE), false);
    assert.ok(logs.every((line) => !line.includes(FIXTURE)));

    const shown = await engine.memory.show(result.cards[0].id, principalFor(agentId), userAgent);
    assert.equal(shown.origin, "internal");
    assert.equal(shown.createdAt, createdAt);
    assert.equal(shown.provenance, "imported");
    assert.equal(shown.sourceRef.length, 500);
    assert.equal(shown.text.includes("flowerpot"), true);

    const listed = await engine.memory.list({ topic: "spare key flowerpot" }, principalFor(agentId), userAgent);
    assert.ok(listed.items.some((c) => c.id === shown.id));

    await engine.close({ budgetMs: 5_000 });
  });

  it("second call with the same key is matched-existing and does not add a row", async () => {
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-match-state-") }),
      config(freshBaseDbPath("imp-match-")),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const first = await engine.memory.import(importReq(agentId, [card("k1", "Bernd drinks oat milk.")]), principalFor(agentId), systemAgent);
    const second = await engine.memory.import(importReq(agentId, [card("k1", "Bernd drinks oat milk.")]), principalFor(agentId), systemAgent);
    assert.equal(first.cards[0].outcome, "created");
    assert.equal(second.created, 0);
    assert.equal(second.matchedExisting, 1);
    assert.equal(second.cards[0].outcome, "matched-existing");
    assert.equal(second.cards[0].reason, "already-imported");
    assert.equal(second.cards[0].id, first.cards[0].id);
    const listed = await engine.memory.list({ topic: "oat milk" }, principalFor(agentId), userAgent);
    assert.equal(listed.items.filter((c) => c.id === first.cards[0].id).length, 1);
    await engine.close({ budgetMs: 5_000 });
  });

  it("a crash between store and ledger resumes as matched-existing", async () => {
    const baseDbPath = freshBaseDbPath("imp-crash-");
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-crash-state-") }),
      config(baseDbPath),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const first = await engine.memory.import(importReq(agentId, [card("k-crash", "The greenhouse code is 4821.")]), principalFor(agentId), systemAgent);
    assert.equal(first.cards[0].outcome, "created");
    rmSync(importLedgerPath(baseDbPath, agentId), { force: true });
    const second = await engine.memory.import(importReq(agentId, [card("k-crash", "The greenhouse code is 4821.")]), principalFor(agentId), systemAgent);
    assert.equal(second.cards[0].outcome, "matched-existing");
    assert.equal(second.cards[0].id, first.cards[0].id);
    const listed = await engine.memory.list({ topic: "greenhouse code" }, principalFor(agentId), userAgent);
    assert.equal(listed.items.filter((c) => c.id === first.cards[0].id).length, 1);
    const shown = await engine.memory.show(first.cards[0].id, principalFor(agentId), userAgent);
    assert.equal(shown.provenance, "imported");
    await engine.close({ budgetMs: 5_000 });
  });

  it("import, forget, re-import is previously-imported-deleted", async () => {
    const stateDir = makeTempDir("imp-forget-state-");
    const engine = createEngine(
      stubHostForDestructiveOps(stateDir),
      config(freshBaseDbPath("imp-forget-")),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "bernd";
    const principal = principalForDestructive(agentId);
    const first = await engine.memory.import(
      { agentId, principal, cards: [card("k-del", "The attic hatch sticks in winter.")] },
      principal,
      systemAgent,
    );
    assert.equal(first.cards[0].outcome, "created");
    const forgotten = await engine.memory.forget(first.cards[0].id, principal, userAgent);
    assert.equal(forgotten.archived, true);
    const again = await engine.memory.import(
      { agentId, principal, cards: [card("k-del", "The attic hatch sticks in winter.")] },
      principal,
      systemAgent,
    );
    assert.equal(again.created, 0);
    assert.equal(again.rejected, 1);
    assert.equal(again.cards[0].outcome, "rejected");
    assert.equal(again.cards[0].reason, "previously-imported-deleted");
    await assert.rejects(() => engine.memory.show(first.cards[0].id, principal, userAgent), (e) => e.code === "not-found");
    await engine.close({ budgetMs: 5_000 });
  });

  it("dryRun reports created without writing", async () => {
    const baseDbPath = freshBaseDbPath("imp-dry-");
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-dry-state-") }),
      config(baseDbPath),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const dry = await engine.memory.import(
      importReq(agentId, [card("k-dry", "The balcony plants need rainwater.")], { dryRun: true }),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(dry.dryRun, true);
    assert.equal(dry.created, 1);
    assert.equal(dry.cards[0].id, undefined);
    assert.equal(existsSync(importLedgerPath(baseDbPath, agentId)), false);
    await assert.rejects(
      () => engine.memory.show(importCardId(agentId, "k-dry"), principalFor(agentId), userAgent),
      (e) => e.code === "not-found",
    );
    await engine.close({ budgetMs: 5_000 });
  });

  it("rejects provenance, empty text, unknown kind, and user origin", async () => {
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-rej-state-") }),
      config(freshBaseDbPath("imp-rej-")),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const p = principalFor(agentId);
    const mixed = await engine.memory.import(importReq(agentId, [
      { idempotencyKey: "a", text: "ok", provenance: "dm" },
      { idempotencyKey: "b", text: "   ", provenance: "imported" },
      { idempotencyKey: "c", text: "wiki note", provenance: "imported", kind: "wiki" },
      { idempotencyKey: "d", text: "ok", provenance: "imported" },
    ]), p, systemAgent);
    assert.equal(mixed.cards[0].reason, "provenance-not-imported");
    assert.equal(mixed.cards[1].reason, "empty-text");
    assert.equal(mixed.cards[2].reason, "invalid-input");
    assert.equal(mixed.cards[3].outcome, "created");

    await assert.rejects(
      () => engine.memory.import(importReq(agentId, [card("e", "nope")]), p, userAgent),
      (e) => e.code === "denied",
    );
    await assert.rejects(
      () => engine.memory.import(importReq(agentId, Array.from({ length: IMPORT_CARD_BATCH_LIMIT + 1 }, (_, i) => card(`k${i}`, "x"))), p, systemAgent),
      (e) => e.code === "invalid-input",
    );
    await engine.close({ budgetMs: 5_000 });
  });

  it("inferred principal plus user scope is principal-unresolved", async () => {
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-unres-state-") }),
      config(freshBaseDbPath("imp-unres-")),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const inferred = { ...principalFor(agentId), trust: "inferred" };
    delete inferred.user;
    const result = await engine.memory.import(
      { agentId, principal: inferred, cards: [card("k-user", "A private user fact.", { scope: "user" })] },
      inferred,
      systemAgent,
    );
    assert.equal(result.cards[0].outcome, "rejected");
    assert.equal(result.cards[0].reason, "principal-unresolved");
    await engine.close({ budgetMs: 5_000 });
  });

  it("abort during embed marks remaining aborted and writes nothing", async () => {
    const controller = new AbortController();
    const embeddings = {
      ...flatEmbedder(),
      embedBatch: async () => {
        controller.abort();
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      },
    };
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-abort-embed-state-") }),
      config(freshBaseDbPath("imp-abort-embed-")),
      { internals: { embeddings } },
    );
    const agentId = "agent-a";
    const aborted = await engine.memory.import(
      importReq(agentId, [card("k-a", "First imported line."), card("k-b", "Second imported line.")], { signal: controller.signal }),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(aborted.cards.every((c) => c.reason === "aborted"), true);
    assert.equal(aborted.created, 0);
    await assert.rejects(
      () => engine.memory.show(importCardId(agentId, "k-a"), principalFor(agentId), userAgent),
      (e) => e.code === "not-found",
    );
    await engine.close({ budgetMs: 5_000 });
  });

  it("abort after the first store rejects the rest; resume matches the first", async () => {
    const controller = new AbortController();
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-abort-store-state-") }),
      config(freshBaseDbPath("imp-abort-store-")),
      { internals: { embeddings: flatEmbedder() } },
    );
    const internals = internalsOf(engine);
    const orig = internals.pool.withWriteDb.bind(internals.pool);
    let stores = 0;
    internals.pool.withWriteDb = async (agentId, fn) => orig(agentId, async (db) => {
      const origStore = db.store.bind(db);
      db.store = async (row) => {
        const out = await origStore(row);
        stores += 1;
        if (stores >= 1) controller.abort();
        return out;
      };
      return fn(db);
    });
    const agentId = "agent-a";
    const aborted = await engine.memory.import(
      importReq(agentId, [card("k-a", "First imported line."), card("k-b", "Second imported line.")], { signal: controller.signal }),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(aborted.cards[0].outcome, "created");
    assert.equal(aborted.cards[1].reason, "aborted");
    assert.equal(aborted.created, 1);
    assert.equal(aborted.rejected, 1);

    const resume = await engine.memory.import(
      importReq(agentId, [card("k-a", "First imported line."), card("k-b", "Second imported line.")]),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(resume.cards[0].outcome, "matched-existing");
    assert.equal(resume.cards[1].outcome, "created");
    await engine.close({ budgetMs: 5_000 });
  });

  it("closed engine rejects import with storage", async () => {
    const engine = createEngine(createStubHost(), config(freshBaseDbPath("imp-closed-")), { internals: { embeddings: flatEmbedder() } });
    await engine.close({ budgetMs: 5_000 });
    await assert.rejects(
      () => engine.memory.import(importReq("agent-a", [card("k", "x")]), principalFor("agent-a"), systemAgent),
      (e) => e.code === "storage",
    );
  });

  it("duplicate idempotencyKey in one batch stores once (apply and dryRun)", async () => {
    const baseDbPath = freshBaseDbPath("imp-dup-");
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-dup-state-") }),
      config(baseDbPath),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const id = importCardId(agentId, "k-dup");
    const dry = await engine.memory.import(
      importReq(agentId, [card("k-dup", "The same line twice."), card("k-dup", "The same line twice.")], { dryRun: true }),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(dry.created, 1);
    assert.equal(dry.matchedExisting, 1);
    assert.equal(dry.cards[0].outcome, "created");
    assert.equal(dry.cards[1].outcome, "matched-existing");
    assert.equal(dry.cards[1].reason, "duplicate-in-batch");
    assert.equal(dry.cards[1].id, id);
    assert.equal(existsSync(importLedgerPath(baseDbPath, agentId)), false);

    const applied = await engine.memory.import(
      importReq(agentId, [card("k-dup", "The same line twice."), card("k-dup", "The same line twice.")]),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(applied.created, 1);
    assert.equal(applied.matchedExisting, 1);
    assert.equal(applied.cards[0].outcome, "created");
    assert.equal(applied.cards[0].id, id);
    assert.equal(applied.cards[1].outcome, "matched-existing");
    assert.equal(applied.cards[1].reason, "duplicate-in-batch");
    assert.equal(applied.cards[1].id, id);
    const listed = await engine.memory.list({ topic: "same line twice" }, principalFor(agentId), userAgent);
    assert.equal(listed.items.filter((c) => c.id === id).length, 1);
    await engine.close({ budgetMs: 5_000 });
  });

  it("imported card ranks above a distractor on the real recall path", async () => {
    const DISTRACTOR = "DISTRACTOR_TOKEN_9C2E";
    function twoAxisEmbedder() {
      const axisOf = (text) => (String(text).includes(DISTRACTOR) ? 1 : 0);
      const vector = (text) => Array.from({ length: 384 }, (_, i) => (i === axisOf(text) ? 1 : 0));
      return {
        embed: async (t) => vector(t),
        embedQuery: async (t) => vector(t),
        embedPassage: async (t) => vector(t),
        embedBatch: async (texts) => texts.map(vector),
        shutdown: async () => {},
      };
    }
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-recall-state-") }),
      config(freshBaseDbPath("imp-recall-")),
      { internals: { embeddings: twoAxisEmbedder() } },
    );
    const agentId = "agent-a";
    const result = await engine.memory.import(
      importReq(agentId, [
        card("k-hit", `The spare key lives under the third flowerpot. ${FIXTURE}`),
        card("k-miss", `A completely unrelated weather note. ${DISTRACTOR}`),
      ]),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(result.created, 2);
    const recalled = await engine.recall({
      query: "spare key flowerpot",
      principal: principalFor(agentId),
      agent: userAgent,
      signal: AbortSignal.timeout(8_000),
    });
    const memories = recalled.blocks?.find((b) => b.name === "memories")?.text || "";
    assert.equal(memories.includes(FIXTURE), true);
    const hitAt = memories.indexOf(FIXTURE);
    const missAt = memories.indexOf(DISTRACTOR);
    assert.ok(missAt === -1 || hitAt < missAt, "imported card ranks above the distractor");
    await engine.close({ budgetMs: 5_000 });
  });

  it("tombstone-blocked rejects a new key whose text is tombstoned", async () => {
    const baseDbPath = freshBaseDbPath("imp-tomb-");
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-tomb-state-") }),
      config(baseDbPath),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const text = "The cellar hatch sticks in January.";
    const tombstone = buildTombstone({
      card: { id: "aaaaaaaa-1111-4111-8111-111111111111", text, scope: "agent-private", storedBy: agentId },
      agentId,
      actor: "user",
      actorType: "human",
      reason: "test",
      sourceOp: "forget",
    });
    appendTombstoneToRegistry(baseDbPath, agentId, { ...tombstone, status: "committed" });
    const result = await engine.memory.import(
      importReq(agentId, [card("k-tomb", text)]),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(result.cards[0].outcome, "rejected");
    assert.equal(result.cards[0].reason, "tombstone-blocked");
    await engine.close({ budgetMs: 5_000 });
  });

  it("correct-superseded re-import is previously-imported-deleted", async () => {
    const stateDir = makeTempDir("imp-corr-state-");
    const engine = createEngine(
      stubHostForDestructiveOps(stateDir),
      config(freshBaseDbPath("imp-corr-")),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "bernd";
    const principal = principalForDestructive(agentId);
    const first = await engine.memory.import(
      { agentId, principal, cards: [card("k-corr", "The attic window faces west.")] },
      principal,
      systemAgent,
    );
    assert.equal(first.cards[0].outcome, "created");
    await engine.memory.correct(first.cards[0].id, "The attic window faces east.", principal, userAgent);
    const again = await engine.memory.import(
      { agentId, principal, cards: [card("k-corr", "The attic window faces west.")] },
      principal,
      systemAgent,
    );
    assert.equal(again.cards[0].outcome, "rejected");
    assert.equal(again.cards[0].reason, "previously-imported-deleted");
    await engine.close({ budgetMs: 5_000 });
  });

  it("scope user and workspace succeed with a proved principal", async () => {
    const stateDir = makeTempDir("imp-scope-state-");
    const shared = join(stateDir, "workspaces", "shared-ws");
    mkdirSync(shared, { recursive: true });
    const engine = createEngine(
      createStubHost({ stateDir, workspaceDir: async () => shared }),
      config(freshBaseDbPath("imp-scope-")),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const USER = `user:v1:${"a".repeat(64)}`;
    const p = {
      agentId,
      channel: "telegram",
      accountId: "default",
      chat: { id: "c1", kind: "direct" },
      trust: "proved",
      user: USER,
    };
    const userResult = await engine.memory.import(
      { agentId, principal: p, cards: [card("k-user-ok", "A private user fact about oat milk.", { scope: "user" })] },
      p,
      systemAgent,
    );
    assert.equal(userResult.cards[0].outcome, "created", JSON.stringify(userResult.cards[0]));
    const shownUser = await engine.memory.show(userResult.cards[0].id, p, userAgent);
    assert.equal(shownUser.scope, "user");

    const wsResult = await engine.memory.import(
      { agentId, principal: p, cards: [card("k-ws-ok", "The team printer is in the hallway.", { scope: "workspace" })] },
      p,
      systemAgent,
    );
    assert.equal(wsResult.cards[0].outcome, "created", JSON.stringify(wsResult.cards[0]));
    const shownWs = await engine.memory.show(wsResult.cards[0].id, p, userAgent);
    assert.equal(shownWs.scope, "workspace");
    await engine.close({ budgetMs: 5_000 });
  });

  it("kind is stored as category", async () => {
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-kind-state-") }),
      config(freshBaseDbPath("imp-kind-")),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const result = await engine.memory.import(
      importReq(agentId, [card("k-kind", "Node 22 is the supported runtime.", { kind: "knowledge" })]),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(result.cards[0].outcome, "created");
    const row = await internalsOf(engine).pool.withDb(agentId, (db) => db.getById(result.cards[0].id));
    assert.equal(row.category, "knowledge");
    await engine.close({ budgetMs: 5_000 });
  });

  it("background true and agentId mismatch are denied or invalid-input without card text", async () => {
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-deny-state-") }),
      config(freshBaseDbPath("imp-deny-")),
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-a";
    const secret = `SECRET_DENY_${FIXTURE}`;
    await assert.rejects(
      () => engine.memory.import(importReq(agentId, [card("k-bg", secret)]), principalFor(agentId), { origin: "system", background: true }),
      (e) => e.code === "denied" && !String(e.message).includes(secret) && !String(e.stack || "").includes(secret),
    );
    await assert.rejects(
      () => engine.memory.import(importReq(agentId, [card("k-mm", secret)]), principalFor("other-agent"), systemAgent),
      (e) => e.code === "invalid-input" && !String(e.message).includes(secret),
    );
    await assert.rejects(
      () => engine.memory.import(
        { agentId, principal: principalFor("other-agent"), cards: [card("k-mm2", secret)] },
        principalFor(agentId),
        systemAgent,
      ),
      (e) => e.code === "invalid-input" && !String(e.message).includes(secret),
    );
    await engine.close({ budgetMs: 5_000 });
  });

  it("batch of 500 is accepted; embedBatch is called once", async () => {
    let batchCalls = 0;
    const embeddings = {
      ...flatEmbedder(),
      embedBatch: async (texts) => {
        batchCalls += 1;
        return texts.map(() => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)));
      },
    };
    const engine = createEngine(
      createStubHost({ stateDir: makeTempDir("imp-500-state-") }),
      config(freshBaseDbPath("imp-500-")),
      { internals: { embeddings } },
    );
    const agentId = "agent-a";
    const dry = await engine.memory.import(
      importReq(agentId, Array.from({ length: IMPORT_CARD_BATCH_LIMIT }, (_, i) => card(`k${i}`, `batch line ${i}`)), { dryRun: true }),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(dry.created, IMPORT_CARD_BATCH_LIMIT);
    assert.equal(batchCalls, 0);
    const three = await engine.memory.import(
      importReq(agentId, [card("e1", "embed one."), card("e2", "embed two."), card("e3", "embed three.")]),
      principalFor(agentId),
      systemAgent,
    );
    assert.equal(three.created, 3);
    assert.equal(batchCalls, 1);
    await engine.close({ budgetMs: 5_000 });
  });
});

describe("imported origin internal vs GC", () => {
  it("selectCandidatesForGc does not skip origin internal", () => {
    const ids = selectCandidatesForGc([
      { id: "a", origin: "internal", status: "active", memoryStrength: 0.1, createdAt: 1 },
      { id: "b", origin: "dm", status: "active", memoryStrength: 0.1, createdAt: 1 },
    ], { minMemoryStrength: 0.5 });
    assert.deepEqual([...ids].sort(), ["a", "b"]);
  });
});

describe("N18-2-4: memory.import/unimport/rebind/unbind hold pool lease through TimeoutError.settlement", () => {
  it("awaits write settlements for import, unimport, rebind and unbind before releasing lease", async (t) => {
    const { TimeoutError } = await import("../lib/with-timeout.js");
    const { createMemoryImport } = await import("../engine/memory-ops/import.js");
    const { createMemoryUnimport } = await import("../engine/memory-ops/unimport.js");
    const { createMemoryRebind } = await import("../engine/memory-ops/rebind.js");
    const { createImportLedger } = await import("../engine/memory-ops/import-ledger.js");
    const { channelIdentityUserPrincipal } = await import("../lib/memory-request-context.js");
    const { rmSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");

    const baseDbPath = freshBaseDbPath("n18-2-4-");
    mkdirSync(baseDbPath, { recursive: true });
    const workspaceDir = makeTempDir("n18-2-4-ws-");
    const archiveDir = makeTempDir("n18-2-4-arch-");
    t.after(() => {
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
      rmSync(archiveDir, { recursive: true, force: true });
    });

    const rows = new Map();
    const opsContext = {
      async resolve(p) {
        return {
          agentId: p.agentId,
          workspaceDir,
          workspaceIdentity: "workspace:v1:ws",
          userPrincipal: p.userPrincipal || "",
          memoryCtx: { agentId: p.agentId, workspaceDir, workspaceIdentity: "workspace:v1:ws" },
        };
      },
      assertOpen() {},
    };

    // 1) import: MemoryDB.store TimeoutError settles inside pool.withWriteDb -> created + ledger recorded
    let importLeaseOpen = false;
    let importSettledInsideLease = false;
    const importEntered = Promise.withResolvers();
    const importGate = Promise.withResolvers();
    const importPool = {
      async withReadOnlyReadDbs(_agents, fn) { return fn([]); },
      async withWriteDb(_agentId, fn) {
        importLeaseOpen = true;
        try {
          return await fn({
            async init() {},
            async getById(id) { return rows.get(id) || null; },
            async store(row) {
              importEntered.resolve();
              const settlement = importGate.promise.then(() => {
                importSettledInsideLease = importLeaseOpen;
                rows.set(row.id, row);
              });
              throw new TimeoutError("MemoryDB.store", 25_000, settlement);
            },
          });
        } finally {
          importLeaseOpen = false;
        }
      },
    };
    const importLedger = createImportLedger({ baseDbPath });
    const { importCards } = createMemoryImport({
      opsContext,
      pool: importPool,
      embeddings: flatEmbedder(),
      baseDbPath,
      importLedger,
      logger: { warn() {}, debug() {}, info() {} },
    });
    const impPromise = importCards(
      {
        agentId: "agent-a",
        principal: principalFor("agent-a"),
        dryRun: false,
        cards: [{
          idempotencyKey: "k-timeout",
          provenance: "imported",
          text: "Imported timeout card stays consistent.",
          scope: "workspace",
          sourceRef: "hermes:default:MEMORY.md#1;run=run1",
        }],
      },
      principalFor("agent-a"),
      systemAgent,
    );
    await Promise.race([
      importEntered.promise,
      impPromise.then((r) => { throw new Error(`import finished before store: ${JSON.stringify(r)}`); }),
    ]);
    await new Promise((r) => setImmediate(r));
    assert.equal(importLeaseOpen, true, "import pool lease stays held during store settlement");
    importGate.resolve();
    const impRes = await impPromise;
    assert.equal(importSettledInsideLease, true);
    assert.equal(impRes.created, 1);
    const createdId = impRes.cards[0].id;
    assert.ok(rows.has(createdId));

    // 2) unimport: MemoryDB.tombstone TimeoutError settles inside pool.withWriteDb -> undone + audit written
    let unimportLeaseOpen = false;
    let unimportSettledInsideLease = false;
    const unimportEntered = Promise.withResolvers();
    const unimportGate = Promise.withResolvers();
    const unimportPool = {
      async withWriteDb(_agentId, fn) {
        unimportLeaseOpen = true;
        try {
          return await fn({
            table: {},
            async init() { return true; },
            async getById(id) { return rows.get(id) || null; },
            async tombstone(id) {
              unimportEntered.resolve();
              const settlement = unimportGate.promise.then(() => {
                unimportSettledInsideLease = unimportLeaseOpen;
                const cur = rows.get(id);
                if (cur) rows.set(id, { ...cur, status: "deleted" });
                return { ok: true, id };
              });
              throw new TimeoutError(`MemoryDB.tombstone:${id}`, 25_000, settlement);
            },
          });
        } finally {
          unimportLeaseOpen = false;
        }
      },
    };
    const { unimport } = createMemoryUnimport({
      opsContext,
      pool: unimportPool,
      baseDbPath,
      archiveDir,
      importLedger,
      logger: { warn() {}, debug() {}, info() {} },
    });
    const unimpPromise = unimport(
      { agentId: "agent-a", importRunId: "run1", dryRun: false },
      principalFor("agent-a"),
      systemAgent,
    );
    await Promise.race([
      unimportEntered.promise,
      unimpPromise.then((r) => { throw new Error(`unimport finished before tombstone: ${JSON.stringify(r)}`); }),
    ]);
    await new Promise((r) => setImmediate(r));
    assert.equal(unimportLeaseOpen, true, "unimport pool lease stays held during tombstone settlement");
    unimportGate.resolve();
    const unimpRes = await unimpPromise;
    assert.equal(unimportSettledInsideLease, true);
    assert.equal(unimpRes.unimported, 1);
    const auditLines = readFileSync(join(workspaceDir, ".adaptive-learning", "destructive-ops.jsonl"), "utf8")
      .trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(auditLines.some((e) => e.event === "memory.unimported" && e.memoryId === createdId));

    // 3) rebind & unbind: MemoryDB.update TimeoutError settles inside pool.withWriteDb
    const fromOwner = channelIdentityUserPrincipal("telegram", "12345", "default");
    const userCardId = "22222222-2222-4222-8222-222222222222";
    rows.set(userCardId, {
      id: userCardId,
      scope: "user",
      ownerUserId: fromOwner,
      status: "active",
      updatedAt: 1000,
    });
    let rebindLeaseOpen = false;
    let rebindSettledInsideLease = false;
    let currentEntered = Promise.withResolvers();
    let currentGate = Promise.withResolvers();
    const rebindPool = {
      async withWriteDb(_agentId, fn) {
        rebindLeaseOpen = true;
        try {
          return await fn({
            table: {},
            async init() { return true; },
            async *scanActiveBatches() { yield [rows.get(userCardId)]; },
            async getById(id) { return rows.get(id) || null; },
            async update(id, patch) {
              currentEntered.resolve();
              const gate = currentGate;
              const settlement = gate.promise.then(() => {
                rebindSettledInsideLease = rebindLeaseOpen;
                rows.set(id, { ...rows.get(id), ...patch });
              });
              throw new TimeoutError(`MemoryDB.update.inPlace:${id}`, 25_000, settlement);
            },
          });
        } finally {
          rebindLeaseOpen = false;
        }
      },
    };
    const { rebind, unbind } = createMemoryRebind({
      opsContext,
      pool: rebindPool,
      baseDbPath,
      logger: { warn() {}, debug() {}, info() {} },
    });
    const rebindPromise = rebind(
      { agentId: "agent-a", fromIdentity: { channel: "telegram", identityKey: "12345" }, toUser: "harness-u1", dryRun: false },
      principalFor("agent-a"),
      systemAgent,
    );
    await Promise.race([
      currentEntered.promise,
      rebindPromise.then((r) => { throw new Error(`rebind finished before update: ${JSON.stringify(r)}`); }),
    ]);
    await new Promise((r) => setImmediate(r));
    assert.equal(rebindLeaseOpen, true, "rebind pool lease stays held during update settlement");
    currentGate.resolve();
    const rebindRes = await rebindPromise;
    assert.equal(rebindSettledInsideLease, true);
    assert.equal(rebindRes.rebound, 1);

    rebindSettledInsideLease = false;
    currentEntered = Promise.withResolvers();
    currentGate = Promise.withResolvers();
    const unbindPromise = unbind(
      { rebindId: rebindRes.rebindId, dryRun: false },
      principalFor("agent-a"),
      systemAgent,
    );
    await Promise.race([
      currentEntered.promise,
      unbindPromise.then((r) => { throw new Error(`unbind finished before update: ${JSON.stringify(r)}`); }),
    ]);
    await new Promise((r) => setImmediate(r));
    assert.equal(rebindLeaseOpen, true, "unbind pool lease stays held during update settlement");
    currentGate.resolve();
    const unbindRes = await unbindPromise;
    assert.equal(rebindSettledInsideLease, true);
    assert.equal(unbindRes.unbound, 1);
    assert.equal(rows.get(userCardId).ownerUserId, fromOwner);
  });

  it("N19-2-1 & N18-2-4: rebind/unbind reject MemoryDB.update.query timeout and import/unimport drain read timeouts inside lease", async (t) => {
    const { TimeoutError } = await import("../lib/with-timeout.js");
    const { createMemoryImport } = await import("../engine/memory-ops/import.js");
    const { createMemoryUnimport } = await import("../engine/memory-ops/unimport.js");
    const { createMemoryRebind } = await import("../engine/memory-ops/rebind.js");
    const { createImportLedger } = await import("../engine/memory-ops/import-ledger.js");
    const { channelIdentityUserPrincipal } = await import("../lib/memory-request-context.js");
    const { rmSync } = await import("node:fs");

    const baseDbPath = freshBaseDbPath("n19-2-1-");
    mkdirSync(baseDbPath, { recursive: true });
    const workspaceDir = makeTempDir("n19-2-1-ws-");
    const archiveDir = makeTempDir("n19-2-1-arch-");
    t.after(() => {
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
      rmSync(archiveDir, { recursive: true, force: true });
    });
    const opsContext = {
      async resolve(p) {
        return {
          agentId: p.agentId,
          workspaceDir,
          workspaceIdentity: "workspace:v1:ws",
          userPrincipal: p.userPrincipal || "",
          memoryCtx: { agentId: p.agentId, workspaceDir, workspaceIdentity: "workspace:v1:ws" },
        };
      },
      assertOpen() {},
    };
    const systemAgent = { origin: "system", background: false };
    const fromOwner = channelIdentityUserPrincipal("telegram", "99901", "default");
    const userCardId = "33333333-3333-4333-8333-333333333333";
    const cardRow = { id: userCardId, scope: "user", ownerUserId: fromOwner, status: "active", updatedAt: 1000 };

    // 1) rebind: MemoryDB.update.query timeout must drain settlement and fail (not count as rebound)
    let queryLeaseOpen = false;
    let querySettledInsideLease = false;
    let queryEntered = Promise.withResolvers();
    let queryGate = Promise.withResolvers();
    let failWithQueryTimeout = true;
    const rebindPool = {
      async withWriteDb(_agentId, fn) {
        queryLeaseOpen = true;
        try {
          return await fn({
            table: {},
            async init() { return true; },
            async *scanActiveBatches() { yield [cardRow]; },
            async getById(id) { return id === userCardId ? cardRow : null; },
            async update(id, patch) {
              if (!failWithQueryTimeout) {
                Object.assign(cardRow, patch);
                return;
              }
              queryEntered.resolve();
              const gate = queryGate;
              const settlement = gate.promise.then(() => {
                querySettledInsideLease = queryLeaseOpen;
                return [cardRow];
              });
              throw new TimeoutError(`MemoryDB.update.query:${id}`, 10_000, settlement);
            },
          });
        } finally {
          queryLeaseOpen = false;
        }
      },
    };
    const { rebind, unbind, ledger } = createMemoryRebind({
      opsContext, pool: rebindPool, baseDbPath, logger: { warn() {}, debug() {}, info() {} },
    });
    const badRebind = rebind(
      { agentId: "agent-a", fromIdentity: { channel: "telegram", identityKey: "99901" }, toUser: "harness-u2", dryRun: false },
      principalFor("agent-a"),
      systemAgent,
    );
    await queryEntered.promise;
    assert.equal(queryLeaseOpen, true);
    queryGate.resolve();
    await assert.rejects(() => badRebind, /rebind update failed/);
    assert.equal(querySettledInsideLease, true);
    assert.equal(cardRow.ownerUserId, fromOwner, "owner unchanged on pre-write query timeout");

    // Now succeed rebind, then fail unbind with MemoryDB.update.query timeout: ledger must NOT mark reversed
    failWithQueryTimeout = false;
    const okRebind = await rebind(
      { agentId: "agent-a", fromIdentity: { channel: "telegram", identityKey: "99901" }, toUser: "harness-u2", dryRun: false },
      principalFor("agent-a"),
      systemAgent,
    );
    assert.equal(okRebind.rebound, 1);
    assert.notEqual(cardRow.ownerUserId, fromOwner);

    failWithQueryTimeout = true;
    querySettledInsideLease = false;
    queryEntered = Promise.withResolvers();
    queryGate = Promise.withResolvers();
    const badUnbind = unbind({ rebindId: okRebind.rebindId, dryRun: false }, principalFor("agent-a"), systemAgent);
    await queryEntered.promise;
    assert.equal(queryLeaseOpen, true);
    queryGate.resolve();
    await assert.rejects(() => badUnbind, /unbind update failed/);
    assert.equal(querySettledInsideLease, true);
    assert.equal(ledger.load(okRebind.rebindId).reversed, false, "failed unbind must not mark rebind reversed");

    // 2) import lookupById + post-store readback, and unimport dryRun drain TimeoutError.settlement inside lease
    const importLedger = createImportLedger({ baseDbPath, logger: { warn() {}, debug() {}, info() {} } });
    const rows = new Map();
    let impLeaseOpen = false;
    let lookupSettledInside = false;
    let readbackSettledInside = false;
    let mode = "lookup-timeout";
    const importPool = {
      async withWriteDb(_agentId, fn) {
        impLeaseOpen = true;
        try {
          return await fn({
            table: {},
            async init() { return true; },
            async getById(id) {
              if (mode === "lookup-timeout") {
                const g = Promise.withResolvers();
                setImmediate(() => g.resolve(null));
                throw new TimeoutError(`MemoryDB.getById:${id}`, 10_000, g.promise.then((v) => { lookupSettledInside = impLeaseOpen; return v; }));
              }
              if (mode === "readback-timeout" && rows.has(id)) {
                const g = Promise.withResolvers();
                setImmediate(() => g.resolve(rows.get(id)));
                throw new TimeoutError(`MemoryDB.getById:${id}`, 10_000, g.promise.then((v) => { readbackSettledInside = impLeaseOpen; return v; }));
              }
              return rows.get(id) || null;
            },
            async store(row) { rows.set(row.id, row); return row.id; },
            async delete(id) { rows.delete(id); },
          });
        } finally {
          impLeaseOpen = false;
        }
      },
      async withReadOnlyReadDbs(_agentId, fn) { return fn([]); },
    };
    const { importCards } = createMemoryImport({
      opsContext,
      pool: importPool,
      embeddings: flatEmbedder(),
      baseDbPath,
      importLedger,
      logger: { warn() {}, debug() {}, info() {} },
    });
    const resLookupTimeout = await importCards(
      { agentId: "agent-a", importRunId: "run-r1", principal: principalFor("agent-a"), cards: [{ idempotencyKey: "k-read", text: "Hello", scope: "agent-private", provenance: "imported" }] },
      principalFor("agent-a"),
      systemAgent,
    );
    assert.equal(resLookupTimeout.rejected, 1);
    assert.equal(lookupSettledInside, true, "import lookupById timeout settles inside lease");

    mode = "readback-timeout";
    const resReadbackTimeout = await importCards(
      { agentId: "agent-a", importRunId: "run-r1", principal: principalFor("agent-a"), cards: [{ idempotencyKey: "k-read", text: "Hello", scope: "agent-private", provenance: "imported" }] },
      principalFor("agent-a"),
      systemAgent,
    );
    assert.equal(resReadbackTimeout.created, 1);
    assert.equal(readbackSettledInside, true, "import post-store digest readback timeout settles inside lease");

    // 3) unimport dryRun drains TimeoutError.settlement inside lease
    let dryLeaseOpen = false;
    let drySettledInside = false;
    const dryPool = {
      async withWriteDb(_agentId, fn) {
        dryLeaseOpen = true;
        try {
          return await fn({
            table: {},
            async init() { return true; },
            async getById(id) {
              const g = Promise.withResolvers();
              setImmediate(() => g.resolve(rows.get(id) || null));
              throw new TimeoutError(`MemoryDB.getById:${id}`, 10_000, g.promise.then((v) => { drySettledInside = dryLeaseOpen; return v; }));
            },
          });
        } finally {
          dryLeaseOpen = false;
        }
      },
    };
    const { unimport } = createMemoryUnimport({
      opsContext, pool: dryPool, baseDbPath, archiveDir, importLedger, logger: { warn() {}, debug() {}, info() {} },
    });
    const dryRes = await unimport({ agentId: "agent-a", importRunId: "run-r1", dryRun: true }, principalFor("agent-a"), systemAgent);
    assert.equal(dryRes.failed, 1);
    assert.equal(drySettledInside, true, "unimport dryRun timeout settles inside lease");
  });
});
