/**
 * tests/e1-memory-ops-read.test.js — E1 Task 4: Engine.memory.list / .show.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tombstoneRegistryDir } from "../lib/tombstone.js";

import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const config = (baseDbPath) => ({
  baseDbPath,
  embedding: { provider: "local-transformers", local: { dimensions: 384 } },
  autoCapture: false, autoRecall: true,
  neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
  merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
  temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
  runtime: { recallTimeoutMs: 10_000 },
  // Two captures in one test must land as two distinct facts; the flat
  // embedder below always returns the same vector, so the duplicate check
  // must be pushed past 1.0 (see AGENTS.md's flat-embedder note).
  duplicateThreshold: 1.01,
});

// A fixed 384-dimension vector: the stub-host engine never loads a real model.
function flatEmbedder() {
  const vector = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
  const one = async () => vector();
  return { embed: one, embedQuery: one, embedPassage: one, embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} };
}

function principalFor(agentId) {
  return { agentId, workspace: "workspace:v1:main", channel: "telegram", accountId: "default", chat: { id: "c1", kind: "direct" }, trust: "proved" };
}

// engine.memory.forget writes an audit line under `<workspaceDir>/.adaptive-learning`
// (lib/sql-safety.js's appendDestructiveOpLog) and fails closed when
// workspaceDir is falsy — createStubHost's default `workspaceDir` resolves to
// `undefined`. A real, writable per-agent path is needed for case (d); a
// claimed `workspace` identity would conflict with the canonical identity
// that real directory resolves to (engine/identity/principal.js), so this
// principal leaves `workspace` unclaimed (same as tests/e1-memory-ops-write.test.js).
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
function principalForDestructive(agentId) {
  return { agentId, channel: "telegram", accountId: "default", chat: { id: "c1", kind: "direct" }, trust: "proved" };
}

const agent = { origin: "user", background: false };

async function seed(engine, agentId, text, principalFactory = principalFor) {
  const principal = principalFactory(agentId);
  const outcome = await engine.capture({
    agentId,
    principal,
    agent,
    messages: [
      { role: "user", content: text },
      { role: "assistant", content: "noted." },
    ],
    sessionKey: `agent:${agentId}:main`,
    incognito: false,
    signal: AbortSignal.timeout(8_000),
  }).done;
  assert.equal(outcome.reason, undefined, `capture not skipped: ${outcome.reason}`);
  assert.ok(outcome.stored >= 1, `capture stored at least one fact (${outcome.stored})`);
}

// Direct row mutation, the way tests/gc-superseded-scan.test.js seeds
// non-active statuses: through the engine's own write pool, never a second
// capture (a status/createdAt change is not something MemoryOps writes yet).
async function patchRow(engine, agentId, id, patch) {
  await internalsOf(engine).pool.withDb(agentId, (db) => db.update(id, patch));
}

describe("Engine.memory.list / .show (E1 Task 4)", () => {
  it("(a) list({ topic }) returns the seeded fact with scope agent-private and a numeric score", async () => {
    const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
    const engine = createEngine(host, { ...config(makeTempDir("e1-read-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-a";
    await seed(engine, agentId, "Please remember that I always prefer green tea over coffee in the morning.");

    const principal = principalFor(agentId);
    const result = await engine.memory.list({ topic: "green tea" }, principal, agent);
    assert.equal(result.agentId, agentId);
    assert.equal(result.truncated, false);
    assert.ok(result.items.length >= 1, "the seeded fact is found by topic");
    const card = result.items[0];
    assert.equal(card.scope, "agent-private");
    assert.equal(typeof card.score, "number");
    assert.equal(typeof card.id, "string");

    await engine.close({ budgetMs: 5_000 });
  });

  it("(b) list({ since: 0, limit: 1 }) over two facts returns 1 item with truncated: true", async () => {
    const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
    const engine = createEngine(host, { ...config(makeTempDir("e1-read-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-b";
    await seed(engine, agentId, "My sister Mira lives in Lisbon and visits every spring.");
    await seed(engine, agentId, "The office WiFi password is stored in the shared vault under 'network'.");

    const principal = principalFor(agentId);
    const result = await engine.memory.list({ since: 0, limit: 1 }, principal, agent);
    assert.equal(result.items.length, 1);
    assert.equal(result.truncated, true);

    await engine.close({ budgetMs: 5_000 });
  });

  it("(c) show(id) returns the card, and show(randomUUID()) is not-found", async () => {
    const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
    const engine = createEngine(host, { ...config(makeTempDir("e1-read-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-c";
    await seed(engine, agentId, "The quarterly planning doc lives in the shared drive under 'Q3'.");

    const principal = principalFor(agentId);
    const listed = await engine.memory.list({ topic: "quarterly planning" }, principal, agent);
    assert.ok(listed.items.length >= 1);
    const id = listed.items[0].id;

    const card = await engine.memory.show(id, principal, agent);
    assert.equal(card.id, id);
    assert.equal(card.scope, "agent-private");
    assert.equal(card.score, undefined);

    await assert.rejects(
      () => engine.memory.show(randomUUID(), principal, agent),
      (err) => err.code === "not-found",
    );

    await engine.close({ budgetMs: 5_000 });
  });

  it("(d) show(id) is not-found after engine.memory.forget(id)", async () => {
    const host = stubHostForDestructiveOps(makeTempDir("e1-read-state-"));
    // A forget test's baseDbPath must nest under its OWN fresh root, not
    // directly under the shared OS tmp dir: the tombstone registry lives
    // beside baseDbPath's PARENT (lib/tombstone.js), keyed only by agentId —
    // see tests/e1-memory-ops-write.test.js's freshBaseDbPath for the full
    // rationale.
    const engine = createEngine(host, { ...config(join(makeTempDir("e1-read-db-root-"), "lancedb-namespaced")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-d";
    await seed(engine, agentId, "The garage door code was changed last week to 4471.", principalForDestructive);

    const principal = principalForDestructive(agentId);
    const listed = await engine.memory.list({ topic: "garage door code" }, principal, agent);
    assert.ok(listed.items.length >= 1);
    const id = listed.items[0].id;

    const forgotten = await engine.memory.forget(id, principal, agent);
    assert.equal(forgotten.archived, true);

    await assert.rejects(
      () => engine.memory.show(id, principal, agent),
      (err) => err.code === "not-found",
    );

    await engine.close({ budgetMs: 5_000 });
  });

  it("(e) a card captured by agent anna is not-found for principal agent bernd", async () => {
    const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
    const engine = createEngine(host, { ...config(makeTempDir("e1-read-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    await seed(engine, "anna", "Anna's dog is named Bruno and needs a walk every evening.");

    const annaPrincipal = principalFor("anna");
    const listed = await engine.memory.list({ topic: "dog" }, annaPrincipal, agent);
    assert.ok(listed.items.length >= 1);
    const id = listed.items[0].id;

    const berndPrincipal = principalFor("bernd");
    await assert.rejects(
      () => engine.memory.show(id, berndPrincipal, agent),
      (err) => err.code === "not-found",
    );

    await engine.close({ budgetMs: 5_000 });
  });

  it("(g) show(id) is not-found once the card is archived (fix round 1, anti-oracle)", async () => {
    const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
    const engine = createEngine(host, { ...config(makeTempDir("e1-read-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-g";
    await seed(engine, agentId, "The archived note about the old printer driver is no longer needed.");

    const principal = principalFor(agentId);
    const listed = await engine.memory.list({ topic: "printer driver" }, principal, agent);
    assert.ok(listed.items.length >= 1);
    const id = listed.items[0].id;

    // GC's own archival path (lib/garbage-collector.js) sets exactly this
    // status. The patch goes through the engine's own write pool, a separate
    // LanceDB connection from memoryDbAdapter's cached read table, so show()
    // is not called before the patch (that would cache the pre-patch table).
    await patchRow(engine, agentId, id, { status: "archived" });
    await assert.rejects(
      () => engine.memory.show(id, principal, agent),
      (err) => err.code === "not-found",
    );

    await engine.close({ budgetMs: 5_000 });
  });

  it("(h) show(id) is not-found once the card is superseded (fix round 1, anti-oracle)", async () => {
    const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
    const engine = createEngine(host, { ...config(makeTempDir("e1-read-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-h";
    await seed(engine, agentId, "The old office address was 12 Baker Street before the move.");

    const principal = principalFor(agentId);
    const listed = await engine.memory.list({ topic: "office address" }, principal, agent);
    assert.ok(listed.items.length >= 1);
    const id = listed.items[0].id;

    // /correct's own supersede path (lib/safe-update.js, lib/db-adapter.js)
    // sets exactly this status. As in (g), show() is not called before the
    // patch — memoryDbAdapter's table cache must not observe the pre-patch row.
    await patchRow(engine, agentId, id, { status: "superseded" });
    await assert.rejects(
      () => engine.memory.show(id, principal, agent),
      (err) => err.code === "not-found",
    );

    await engine.close({ budgetMs: 5_000 });
  });

  it("(i) list({ since }) honours an explicit epoch bound past the legacy 30-day window (fix round 1)", async () => {
    const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
    const engine = createEngine(host, { ...config(makeTempDir("e1-read-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-i";
    await seed(engine, agentId, "Ninety days ago the team migrated the old ticketing system.");

    const principal = principalFor(agentId);
    const listed = await engine.memory.list({ topic: "ticketing system" }, principal, agent);
    assert.ok(listed.items.length >= 1);
    const id = listed.items[0].id;

    const ninetyDaysAgo = Date.now() - 90 * 86_400_000;
    await patchRow(engine, agentId, id, { createdAt: ninetyDaysAgo });

    const includesIt = await engine.memory.list({ since: Date.now() - 100 * 86_400_000 }, principal, agent);
    assert.ok(includesIt.items.some((c) => c.id === id), "a since 100 days back reaches a 90-day-old fact");

    const excludesIt = await engine.memory.list({ since: Date.now() - 60 * 86_400_000 }, principal, agent);
    assert.ok(!excludesIt.items.some((c) => c.id === id), "a since 60 days back excludes a 90-day-old fact");

    await engine.close({ budgetMs: 5_000 });
  });

  it("(f) list({}) and list({ topic, since }) are invalid-input", async () => {
    const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
    const engine = createEngine(host, config(makeTempDir("e1-read-db-")), { internals: { embeddings: flatEmbedder() } });
    const principal = principalFor("agent-f");

    await assert.rejects(
      () => engine.memory.list({}, principal, agent),
      (err) => err.code === "invalid-input",
    );
    await assert.rejects(
      () => engine.memory.list({ topic: "x", since: 1 }, principal, agent),
      (err) => err.code === "invalid-input",
    );
    // final review M6: a whitespace-only topic, until with a topic, and until before since.
    for (const q of [{ topic: "   " }, { topic: "x", until: 5 }, { since: 10, until: 5 }]) {
      await assert.rejects(() => engine.memory.list(q, principal, agent), (err) => err.code === "invalid-input", JSON.stringify(q));
    }

    await engine.close({ budgetMs: 5_000 });
  });

  it("(I4) time mode returns the newest cards across a long window, with a truthful truncated", async () => {
    const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
    const engine = createEngine(host, { ...config(makeTempDir("e1-read-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-i4";
    await seed(engine, agentId, "The seed fact that gives the table its ownership columns.");
    const principal = principalFor(agentId);
    const [seedCard] = (await engine.memory.list({ since: 0 }, principal, agent)).items;
    // The seed row is the template for 120 more rows, one hour apart and all
    // older than the seed itself, stored in ascending createdAt order (the
    // storage order a plain LanceDB scan returns).
    const start = Date.now() - 200 * 3_600_000;
    const ids = [];
    await internalsOf(engine).pool.withDb(agentId, async (db) => {
      const template = await db.getById(seedCard.id);
      for (let i = 0; i < 120; i++) {
        const id = randomUUID();
        ids.push(id);
        const { _distance, ...fields } = template;
        await db.store({ ...fields, id, text: `Numbered fact ${i}.`, summary: `Numbered fact ${i}.`, vector: Array.from(template.vector), createdAt: start + i * 3_600_000 });
      }
    });
    // Newest first: the seed, then the numbered facts from 119 down.
    const expected = [seedCard.id, ...ids.slice().reverse()];

    const hundred = await engine.memory.list({ since: 0, limit: 100 }, principal, agent);
    assert.equal(hundred.items.length, 100);
    assert.equal(hundred.truncated, true, "121 cards matched");
    assert.deepEqual(hundred.items.map((c) => c.id), expected.slice(0, 100));

    const twenty = await engine.memory.list({ since: 0, limit: 20 }, principal, agent);
    assert.equal(twenty.truncated, true);
    assert.deepEqual(twenty.items.map((c) => c.id), expected.slice(0, 20));

    const window = await engine.memory.list({ since: start, until: start + 9 * 3_600_000, limit: 100 }, principal, agent);
    assert.equal(window.truncated, false, "exactly the ten cards in the window");
    assert.deepEqual(window.items.map((c) => c.id), ids.slice(0, 10).reverse());

    await engine.close({ budgetMs: 5_000 });
  });
});

describe("Engine.memory: a miss before the first capture is not cached (E1 final review I1)", () => {
  it("show and forget before an agent's first capture, then capture: show and forget find the card", async () => {
    const host = stubHostForDestructiveOps(makeTempDir("e1-read-state-"));
    const engine = createEngine(host, { ...config(join(makeTempDir("e1-read-db-root-"), "lancedb-namespaced")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-i1";
    const principal = principalForDestructive(agentId);

    // Both calls reach lib/db-adapter.js's resolveRawTable while the agent has
    // no directory or table yet; forget still reads through it after I3.
    await assert.rejects(() => engine.memory.show(randomUUID(), principal, agent), (err) => err.code === "not-found");
    await assert.rejects(() => engine.memory.forget(randomUUID(), principal, agent), (err) => err.code === "not-found");

    await seed(engine, agentId, "The bike lock combination is written inside the toolbox lid.", principalForDestructive);
    const listed = await engine.memory.list({ topic: "bike lock" }, principal, agent);
    assert.ok(listed.items.length >= 1);
    const id = listed.items[0].id;

    const card = await engine.memory.show(id, principal, agent);
    assert.equal(card.id, id);
    const forgotten = await engine.memory.forget(id, principal, agent);
    assert.equal(forgotten.archived, true);

    await engine.close({ budgetMs: 5_000 });
  });
});

describe("Engine.memory.state (E1 Task 7)", () => {
  it("counts live agent-private cards, drops a forgotten one, and reports the tombstone", async () => {
    const stateDir = makeTempDir("e1-state-state-");
    const host = stubHostForDestructiveOps(stateDir);
    const engine = createEngine(
      host,
      { ...config(join(makeTempDir("e1-state-db-root-"), "lancedb-namespaced")), autoCapture: true },
      { internals: { embeddings: flatEmbedder() } },
    );
    const agentId = "agent-state";
    await seed(engine, agentId, "The spare key is hidden under the third flowerpot on the porch.", principalForDestructive);
    await seed(engine, agentId, "The Wi-Fi router needs a reboot every couple of weeks.", principalForDestructive);

    const principal = principalForDestructive(agentId);

    const before = await engine.memory.state(principal, agent);
    assert.equal(before.agentId, agentId);
    assert.equal(before.cards.agentPrivate, 2);
    // No workspace/user principal claimed (principalForDestructive), so both
    // shared pools are unreachable for this principal, never counted as 0.
    assert.equal(before.cards.workspace, null);
    assert.equal(before.cards.user, null);
    assert.equal(before.tombstones, 0);
    assert.equal(before.archiveDir, join(stateDir, "memory", "_archive"));

    const listed = await engine.memory.list({ topic: "spare key" }, principal, agent);
    assert.ok(listed.items.length >= 1);
    const id = listed.items[0].id;
    const forgotten = await engine.memory.forget(id, principal, agent);
    assert.equal(forgotten.archived, true);

    const after = await engine.memory.state(principal, agent);
    assert.equal(after.cards.agentPrivate, 1);
    assert.equal(after.tombstones, 1);

    await engine.close({ budgetMs: 5_000 });
  });

  it("(fix round 1, E1-R11) a row with status active and epistemicStatus invalidated is excluded by list AND state", async () => {
    const host = createStubHost({ stateDir: makeTempDir("e1-state-state-") });
    const engine = createEngine(host, { ...config(makeTempDir("e1-state-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-state-invalidated";
    await seed(engine, agentId, "The backup generator fuel needs topping up before winter.");
    await seed(engine, agentId, "The recycling pickup moved to Thursdays this month.");

    const principal = principalFor(agentId);
    const listedBefore = await engine.memory.list({ topic: "backup generator" }, principal, agent);
    assert.ok(listedBefore.items.length >= 1);
    const id = listedBefore.items[0].id;

    const beforeState = await engine.memory.state(principal, agent);
    assert.equal(beforeState.cards.agentPrivate, 2);

    // status stays "active" — only epistemicStatus flips to "invalidated".
    // isRecallEntryLive (lib/recall-pipeline.js) excludes this independently
    // of status, and state()'s SQL filter must mirror that NULL-safely.
    await patchRow(engine, agentId, id, { status: "active", epistemicStatus: "invalidated" });

    const listedAfter = await engine.memory.list({ topic: "backup generator" }, principal, agent);
    assert.ok(!listedAfter.items.some((c) => c.id === id), "list excludes the invalidated row");
    await assert.rejects(
      () => engine.memory.show(id, principal, agent),
      (err) => err.code === "not-found",
      "show excludes the invalidated row",
    );

    const afterState = await engine.memory.state(principal, agent);
    assert.equal(afterState.cards.agentPrivate, 1, "state's live count agrees with list/show");

    await engine.close({ budgetMs: 5_000 });
  });

  it("(fix round 1, E1-R11) tombstones is null when the registry is unreadable, not 0", async () => {
    const stateDir = makeTempDir("e1-state-state-");
    const host = stubHostForDestructiveOps(stateDir);
    const dbRoot = makeTempDir("e1-state-db-root-");
    const baseDbPath = join(dbRoot, "lancedb-namespaced");
    const engine = createEngine(host, { ...config(baseDbPath), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
    const agentId = "agent-state-badregistry";
    await seed(engine, agentId, "The attic insulation was replaced two summers ago.", principalForDestructive);

    const principal = principalForDestructive(agentId);

    // Puts a DIRECTORY where the registry reader expects this agent's
    // `<agentId>.jsonl` file (lib/tombstone.js's registryFile/
    // tombstoneRegistryDir): existsSync(file) sees it and readFileSync(file)
    // fails with EISDIR — a cheap, deterministic "registry unreadable"
    // without ever writing a corrupt tombstone line.
    mkdirSync(join(tombstoneRegistryDir(baseDbPath), `${agentId}.jsonl`), { recursive: true });

    const state = await engine.memory.state(principal, agent);
    assert.equal(state.tombstones, null);

    await engine.close({ budgetMs: 5_000 });
  });
});

it("N47-2-4 list fills its page from visible rows even behind a newer tied batch", async t => {
  const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
  const engine = createEngine(host, { ...config(makeTempDir("e1-read-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
  t.after(() => engine.close({ budgetMs: 5000 }));
  const agentId = "agent-list";
  const principal = principalFor(agentId);
  await seed(engine, agentId, "Please remember that I prefer apple pie every Sunday morning.");
  const [first] = (await engine.memory.list({ since: 0 }, principal, agent)).items;
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const now = Date.now();
  await patchRow(engine, agentId, first.id, { createdAt: now - 10000 });
  await internalsOf(engine).pool.withDb(agentId, async db => {
    const template = await db.getById(first.id);
    for (const [i, id] of ids.entries()) await db.store({ ...template, id, vector: Array.from(template.vector),
      text: "Test row " + i, createdAt: now - (i ? 100 : 5000) });
  });
  for (const id of ids.slice(1)) await patchRow(engine, agentId, id, { scope: "user", ownerUserId: "user:v1:" + "a".repeat(64) });
  const page = await engine.memory.list({ since: 0, limit: 1 }, principal, agent);
  assert.deepEqual(page.items.map(row => row.id), [ids[0]]);
  assert.equal(page.truncated, true);
});

it("N49-2-8 N47-2-5 count, time and topic agree with show on a legacy empty status", async t => {
  const host = createStubHost({ stateDir: makeTempDir("e1-read-state-") });
  const engine = createEngine(host, { ...config(makeTempDir("e1-read-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
  t.after(() => engine.close({ budgetMs: 5000 }));
  const agentId = "agent-status";
  const principal = principalFor(agentId);
  await seed(engine, agentId, "I always prefer green tea to coffee in the morning.");
  const [first] = (await engine.memory.list({ since: 0 }, principal, agent)).items;
  await internalsOf(engine).pool.withDb(agentId, async db => db.table.update({ where: `id = '${first.id}'`, values: { status: "" } }));
  assert.equal((await engine.memory.show(first.id, principal, agent)).id, first.id);
  assert.equal((await engine.memory.state(principal, agent)).cards.agentPrivate, 1);
  for (const query of [{ since: 0 }, { topic: "green tea" }]) {
    assert.deepEqual((await engine.memory.list(query, principal, agent)).items.map(row => row.id), [first.id]);
  }
});

it("N47-2-8 named date windows have local inclusive endpoints across clock changes", async () => {
  const { computeCutoff } = await import("../lib/db-adapter.js");
  const tz = process.env.TZ;
  try {
    process.env.TZ = "Europe/Berlin";
    for (const [month, day] of [[2, 29], [9, 25]]) {
      const now = new Date(2026, month, day + 1, 12).getTime();
      assert.deepEqual(computeCutoff("yesterday", now), {
        from: new Date(2026, month, day).getTime(), to: new Date(2026, month, day + 1).getTime() - 1,
      });
    }
    const now = new Date(2026, 6, 1).getTime();
    assert.equal(computeCutoff("month:mai", now).to, new Date(2026, 5, 1).getTime() - 1);
    assert.equal(computeCutoff({ from: 0, to: now }, now).to, now);
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

it("N48-2-4 a topic search grows past hidden and invalidated hits", async t => {
  const host = createStubHost({ stateDir: makeTempDir("e1-topic-state-") });
  const engine = createEngine(host, { ...config(makeTempDir("e1-topic-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
  t.after(() => engine.close({ budgetMs: 5000 }));
  const agentId = "agent-list";
  const principal = principalFor(agentId);
  await seed(engine, agentId, "Please remember that I prefer apple pie every Sunday morning.");
  const [first] = (await engine.memory.list({ since: 0 }, principal, agent)).items;
  const ids = Array.from({ length: 4 }, () => randomUUID());
  await internalsOf(engine).pool.withDb(agentId, async db => {
    const template = await db.getById(first.id);
    for (const [i, id] of ids.entries()) {
      const vector = Array.from(template.vector);
      vector[1] = (i + 1) / 10;
      await db.store({ ...template, id, vector, text: "Tea row " + i, createdAt: Date.now() - i * 10000 });
    }
  });
  await patchRow(engine, agentId, first.id, { epistemicStatus: "invalidated" });
  for (const id of ids.slice(0, 2)) await patchRow(engine, agentId, id, { scope: "user", ownerUserId: "user:v1:" + "a".repeat(64) });
  const page = await engine.memory.list({ topic: "Tea", limit: 1 }, principal, agent);
  assert.deepEqual(page.items.map(row => row.id), [ids[2]]);
  assert.equal(page.truncated, true);
});

it("N52-2-9 state, list and show exclude cancelled reminders", async t => {
  const host = createStubHost({ stateDir: makeTempDir("state-reminder-") });
  const engine = createEngine(host, { ...config(makeTempDir("state-db-")), autoCapture: true }, { internals: { embeddings: flatEmbedder() } });
  t.after(() => engine.close({ budgetMs: 5000 }));
  const agentId = "agent-reminder";
  const principal = principalFor(agentId);
  await seed(engine, agentId, "The backup generator fuel needs topping up before winter.");
  const [{ id }] = (await engine.memory.list({ topic: "backup generator" }, principal, agent)).items;
  await internalsOf(engine).pool.withDb(agentId, async db => db.table.update({
    where: "id = '" + id + "'", values: { memoryKind: "reminder", reminderStatus: "cancelled" },
  }));
  assert.equal((await engine.memory.list({ topic: "backup generator" }, principal, agent)).items.length, 0);
  assert.equal((await engine.memory.state(principal, agent)).cards.agentPrivate, 0);
  await assert.rejects(() => engine.memory.show(id, principal, agent), err => err.code === "not-found");
});
