import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { appendNeoVectorsToDir, createNeoStore, readNeoVectorIdsFromDir, scoreNeoRecallItem } from "../lib/neo-arch.js";
import { setNeoVectorSpace } from "../lib/neo-vector-space.js";
import { createMigrationConfirmation } from "../lib/reembedding/confirmation.js";
import { createNeoSidecar } from "../lib/reembedding/neo-sidecar.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const SOURCE_SPACE = "embedding:v1:sha256:" + "a".repeat(64);
const TARGET_SPACE = "embedding:v1:sha256:" + "b".repeat(64);
const NOW = Date.parse("2026-12-10T00:00:00Z");
const CARD_TEXT = "Antworte immer kurz und auf Deutsch.";
const TURN_TEXT = "Bitte merk dir, dass der Server im Keller steht.";

const card = (id, statement) => ({
  id, workspaceKey: "ws", agentId: "agent-a", category: "style", statement, status: "active", confidence: 0.9, salience: 0.9,
  sourceSignals: ["sig"], embeddingStatus: "pending", createdAt: new Date(NOW).toISOString(),
});
const turn = (id, content) => ({
  id, workspaceKey: "ws", agentId: "agent-a", sessionId: "s", turnIndex: 1, role: "user", content, categories: [],
  embeddingStatus: "pending", createdAt: new Date(NOW).toISOString(),
});

// Old space: 3 dimensions; new space: 4 dimensions derived from the text.
const newVector = (text) => [text.length, 1, 0, 0];

describe("Neo behavior-card and turn vectors in the re-embedding (7.27.0)", () => {
  let root;
  let neoRoot;
  let generations;
  let record;
  let confirmation;
  let embedded;
  let sidecar;
  const records = new Map();
  const provider = { embedBatch: async (texts) => { embedded.push(...texts); return texts.map(newVector); } };

  const build = (extra = {}) => createNeoSidecar({
    neoRoot,
    stateStore: { get: (id) => records.get(id) ?? null },
    generationPath: (generation) => (existsSync(join(generations, generation)) ? join(generations, generation) : null),
    getProvider: async () => provider,
    sleep: async () => {},
    limits: { localBatchSize: 2, remoteBatchSize: 2 },
    ...extra,
  });

  beforeEach(async () => {
    root = makeTempDir("neo-vectors-");
    neoRoot = join(root, "_neo");
    generations = join(root, "generations");
    mkdirSync(join(generations, "gen-new"), { recursive: true });
    embedded = [];
    confirmation = createMigrationConfirmation({ planDigest: "sha256:" + "c".repeat(64), expiresAt: Date.now() + 60_000 });
    record = {
      id: "mig-1", state: "ready_to_switch", confirmation: confirmation.persisted,
      source: { fingerprintId: SOURCE_SPACE, generation: "legacy-active" },
      target: { generation: "gen-new", fingerprintId: TARGET_SPACE, fingerprint: { provider: "openai", dimensions: 4 } },
      receipts: { copy: { phase: "done" } },
    };
    records.clear();
    records.set(record.id, record);
    const store = createNeoStore(neoRoot, "ws");
    const cards = [card("bc-1", CARD_TEXT)];
    const turns = [turn("tu-1", TURN_TEXT)];
    store.appendBehaviorCards(cards);
    store.appendTurns(turns);
    store.appendEmbeddingQueue([...cards, ...turns]);
    await store.drainEmbeddingQueue({ impact: "low", maxItems: 10, embedder: () => [1, 0, 0], dimensions: 3 });
    sidecar = build();
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
  });
  afterEach(() => { setNeoVectorSpace(neoRoot, null); });

  it("scans behavior cards and turns with the text their vectors were made from", () => {
    const [workspace] = sidecar.scan();
    assert.deepEqual(workspace.items.map((item) => [item.id, item.kind, item.text]), [
      ["bc-1", "behavior", CARD_TEXT],
      ["tu-1", "turn", TURN_TEXT],
    ]);
    assert.deepEqual(workspace.missing, []);
  });

  it("re-embeds them into the private sidecar and reports the counts", async () => {
    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    const status = sidecar.status("mig-1");
    assert.equal(status.state, "complete");
    assert.equal(status.rowsDone, 2);
    assert.deepEqual(embedded.sort(), [CARD_TEXT, TURN_TEXT].sort());
    const [entry] = Object.values(status.workspaces);
    assert.equal(entry.behavior, 1);
    assert.equal(entry.turn, 1);
    assert.equal(entry.missing, 0);
    const dir = join(generations, "gen-new", "neo", Object.keys(status.workspaces)[0]);
    assert.deepEqual([...readNeoVectorIdsFromDir(dir)].sort(), ["bc-1", "tu-1"]);
  });

  it("resumes: a second run embeds only what is missing", async () => {
    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    const store = createNeoStore(neoRoot, "ws");
    store.appendBehaviorCards([card("bc-2", "Nenne immer die Quelle.")]);
    appendNeoVectorsToDir(store.paths.workspaceDir, [{ id: "bc-2", vector: [0, 1, 0] }]);
    embedded.length = 0;
    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    assert.deepEqual(embedded, ["Nenne immer die Quelle."]);
    assert.equal(sidecar.status("mig-1").rowsDone, 3);
  });

  it("reports an entry without text and does not invent one", async () => {
    const store = createNeoStore(neoRoot, "ws");
    store.appendTurns([turn("tu-empty", "   ")]);
    appendNeoVectorsToDir(store.paths.workspaceDir, [{ id: "tu-empty", vector: [0, 0, 1] }, { id: "gone", vector: [0, 1, 1] }]);
    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    assert.equal(sidecar.status("mig-1").state, "complete");
    assert.ok(!embedded.includes(""), "no empty text goes to the provider");
    const [entry] = Object.values(sidecar.status("mig-1").workspaces);
    assert.equal(entry.missing, 2);
    assert.deepEqual([...entry.missingIds].sort(), ["gone", "tu-empty"]);
    const result = await sidecar.prepareSwitch(record);
    assert.equal(Object.values(result.unmigratedVectors)[0], 2);
  });

  it("uses the newest revision of a card", async () => {
    const store = createNeoStore(neoRoot, "ws");
    store.appendBehaviorCards([{ ...card("bc-1", "Antworte ausführlich."), updatedAt: new Date(NOW + 1000).toISOString() }]);
    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    assert.ok(embedded.includes("Antworte ausführlich."));
    assert.ok(!embedded.includes(CARD_TEXT));
  });

  it("after the switch the Neo read paths score behavior cards and turns with the new dimension", async () => {
    const query = "Antworte kurz";
    const queryVector = newVector(CARD_TEXT);
    const live = createNeoStore(neoRoot, "ws");
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
    const before = live.maintenance.readBehaviorCards(10)[0];
    assert.equal(before.embedding.length, 3);
    // A 4-d query against 3-d vectors yields no vector score at all.
    const lexicalOnly = scoreNeoRecallItem(before, query, "behavior", { queryVector });

    await sidecar.start({ id: "mig-1", token: confirmation.token });
    await sidecar.whenIdle();
    const result = await sidecar.prepareSwitch(record);
    assert.equal(result.mode, "complete");
    assert.deepEqual(result.unmigratedVectors, {});
    setNeoVectorSpace(neoRoot, TARGET_SPACE);

    const cards = live.maintenance.readBehaviorCards(10);
    const turns = live.maintenance.readTurns(10);
    assert.equal(cards[0].embedding.length, 4);
    assert.equal(turns[0].embedding.length, 4);
    assert.deepEqual(live.readVector("bc-1"), Array.from(Float32Array.from(newVector(CARD_TEXT))));
    const withVector = scoreNeoRecallItem(cards[0], query, "behavior", { queryVector });
    assert.ok(withVector > lexicalOnly, "the cosine now contributes");
    // The old engine masked out of the new sidecar reads nothing.
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
    assert.equal(live.readVector("bc-1"), undefined);
    assert.equal(live.maintenance.readBehaviorCards(10)[0].embedding, undefined);
  });
});
