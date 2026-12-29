import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { MemoryDB, normalizeExtraFields } from "../engine/store/memory-db.js";
import { AgentDbPool } from "../engine/store/agent-db-pool.js";
import {
  MEDIA_EXTRA_FIELDS, MEDIA_VECTOR_DIM, buildMediaEntry, createMediaStore, mediaEmbeddingIdentity, mediaRowId, normalizeMediaRow,
} from "../engine/store/media-db.js";
import { createMediaSpace, createMediaSpaceRegister } from "../lib/media/space.js";
import { identityId } from "../lib/providers/embedding-identity.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "bernd";
const SHA = "a".repeat(64);
const identity = () => mediaEmbeddingIdentity({ provider: "local-inference", model: "embeddinggemma-300m-test", modalities: ["image", "audio"] });
const vector = (seed = 1) => Array.from({ length: MEDIA_VECTOR_DIM }, (_, i) => Math.sin(seed + i) / 10);
const mediaInput = (extra = {}) => ({
  sourceMessageId: "telegram:chat-1:msg-7", index: 0, mediaSha256: SHA, modality: "image", sessionKey: "agent:bernd:telegram:direct:42",
  origin: "dm", vector: vector(), mime: "image/jpeg", origBytes: 4096, width: 800, height: 600, hostRef: "media://inbound/abc-123", ...extra,
});

/** Directory tree of root as sorted relative paths (a read must leave it unchanged). */
function tree(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const here = rel ? `${rel}/${name}` : name;
      out.push(here);
      if (lstatSync(path).isDirectory()) walk(path, here);
    }
  };
  if (existsSync(root)) walk(root, "");
  return out;
}

const textRow = (id, DIM = 8) => ({
  id, type: "memory", memoryKind: "memory", text: `row ${id}`, vector: Array.from({ length: DIM }, (_, i) => Math.cos(i)), category: "fact", importance: 0.5,
  scope: "agent-private", agentId: AGENT, storedBy: AGENT, workspaceId: "", workspaceKey: "", status: "active",
});

describe("MemoryDB extraFields (V2-9)", () => {
  const handles = [];
  after(async () => { for (const db of handles) await db.shutdown().catch(() => {}); });
  const open = async (dir, extraFields) => {
    const db = new MemoryDB(dir, 8, null, extraFields === undefined ? {} : { extraFields });
    handles.push(db);
    await db.init();
    return db;
  };
  const names = (db) => [...db.schemaFieldNames].sort();

  it("without the option the column list holds no media column, with it the columns appear on a fresh table", async () => {
    const root = makeTempDir("media-extra-fresh-");
    const plain = await open(join(root, "plain"));
    const extended = await open(join(root, "extended"), MEDIA_EXTRA_FIELDS);
    for (const field of MEDIA_EXTRA_FIELDS) {
      assert.ok(!plain.schemaFieldNames.has(field.name), `${field.name} must not exist in a text store`);
      assert.ok(extended.schemaFieldNames.has(field.name), `${field.name} must exist with the option`);
    }
    const textOnly = ["retrievalOperationId", "sourceTextHash"];
    for (const name of textOnly) {
      assert.equal(plain.schemaFieldNames.has(name), true);
      assert.equal(extended.schemaFieldNames.has(name), false);
    }
    assert.deepEqual(
      names(extended).filter((name) => !MEDIA_EXTRA_FIELDS.some((field) => field.name === name)),
      names(plain).filter((name) => !textOnly.includes(name)),
    );
  });

  it("an existing table gets the columns through addColumns, old rows read the defaults, and rows round-trip every type", async () => {
    const dir = join(makeTempDir("media-extra-migrate-"), "agent");
    const before = await open(dir);
    await before.store(textRow("11111111-1111-4111-8111-111111111111"));
    await before.shutdown();
    const after2 = await open(dir, MEDIA_EXTRA_FIELDS);
    assert.ok(after2.schemaFieldNames.has("derivedTextMachine"));
    const old = await after2.getById("11111111-1111-4111-8111-111111111111");
    assert.equal(old.blobState, "ok");
    assert.equal(old.derivedTextMachine, false);
    assert.equal(Number(old.blobBytes), 0);
    await after2.store({ ...textRow("22222222-2222-4222-8222-222222222222"), modality: "audio", blobBytes: 321, derivedTextMachine: true, mime: "audio/ogg" });
    const row = await after2.getById("22222222-2222-4222-8222-222222222222");
    assert.equal(row.modality, "audio");
    assert.equal(Number(row.blobBytes), 321);
    assert.equal(row.derivedTextMachine, true);
    assert.equal(row.mime, "audio/ogg");
  });

  it("a text row stored without the media fields takes their defaults (LanceDB refuses an append with a missing column)", async () => {
    const db = await open(join(makeTempDir("media-extra-default-"), "agent"), MEDIA_EXTRA_FIELDS);
    await db.store(textRow("33333333-3333-4333-8333-333333333333"));
    const row = await db.getById("33333333-3333-4333-8333-333333333333");
    assert.equal(row.blobState, "ok");
    assert.equal(row.hostRef, "");
  });

  it("validates the option", () => {
    assert.deepEqual([...normalizeExtraFields(undefined)], []);
    assert.throws(() => normalizeExtraFields({}), /array/);
    assert.throws(() => normalizeExtraFields([{ name: "bad name", valueSql: "0", sample: 0 }]), /identifier/);
    assert.throws(() => normalizeExtraFields([{ name: "a", valueSql: "0; drop", sample: 0 }]), /valueSql/);
    assert.throws(() => normalizeExtraFields([{ name: "a", valueSql: "0", sample: "x" }]), /sample must be a number/);
    assert.throws(() => normalizeExtraFields([{ name: "a", valueSql: "0", sample: 0 }, { name: "a", valueSql: "0", sample: 0 }]), /duplicated/);
    assert.ok(Object.isFrozen(normalizeExtraFields(MEDIA_EXTRA_FIELDS)));
  });

  it("a field named like a text column is refused", async () => {
    const db = new MemoryDB(join(makeTempDir("media-extra-collide-"), "agent"), 8, null, { extraFields: [{ name: "summary", valueSql: "''", sample: "" }] });
    handles.push(db);
    await assert.rejects(db.init(), /collides with a text column/);
  });
});

describe("AgentDbPool passes extraFields to every MemoryDB", () => {
  it("columns exist in a store opened through the pool, and not without the option", async () => {
    const root = makeTempDir("media-pool-");
    const withFields = new AgentDbPool(join(root, "with"), 8, null, { extraFields: MEDIA_EXTRA_FIELDS });
    const without = new AgentDbPool(join(root, "without"), 8, null);
    try {
      const a = await withFields.withDb(AGENT, async (db) => { await db.init(); return db.schemaFieldNames.has("modality"); });
      const b = await without.withDb(AGENT, async (db) => { await db.init(); return db.schemaFieldNames.has("modality"); });
      assert.equal(a, true);
      assert.equal(b, false);
    } finally {
      await withFields.shutdown();
      await without.shutdown();
    }
  });
});

describe("media row id and entry", () => {
  it("the id is a deterministic UUID that changes with each part", () => {
    const parts = { sourceMessageId: "m1", index: 0, mediaSha256: SHA };
    const id = mediaRowId(parts);
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(mediaRowId({ ...parts }), id);
    assert.notEqual(mediaRowId({ ...parts, index: 1 }), id);
    assert.notEqual(mediaRowId({ ...parts, sourceMessageId: "m2" }), id);
    assert.notEqual(mediaRowId({ ...parts, mediaSha256: "b".repeat(64) }), id);
    assert.throws(() => mediaRowId({ ...parts, mediaSha256: "xyz" }), /mediaSha256/);
  });

  it("an entry always carries sessionKey and origin, a hostRef that is no path, and a 768-d vector", () => {
    const entry = buildMediaEntry({ ...mediaInput(), agentId: AGENT });
    assert.equal(entry.memoryKind, "media");
    assert.equal(entry.scope, "agent-private");
    assert.equal(entry.text, "");
    assert.equal(entry.summary, "[image]", "a row without derived text carries a technical summary (MemoryDB refuses empty rows)");
    assert.throws(() => buildMediaEntry({ ...mediaInput({ sessionKey: "" }), agentId: AGENT }), /sessionKey/);
    assert.throws(() => buildMediaEntry({ ...mediaInput({ origin: undefined }), agentId: AGENT }), /origin/);
    assert.throws(() => buildMediaEntry({ ...mediaInput({ hostRef: "/root/.openclaw/media/x.jpg" }), agentId: AGENT }), /hostRef/);
    assert.throws(() => buildMediaEntry({ ...mediaInput({ vector: [1, 2, 3] }), agentId: AGENT }), /768/);
    assert.throws(() => buildMediaEntry({ ...mediaInput({ text: "Hund" }), agentId: AGENT }), /derivedTextSource/);
    assert.equal(buildMediaEntry({ ...mediaInput({ text: "Hund", derivedTextSource: "image-description", derivedTextMachine: true }), agentId: AGENT }).text, "Hund");
  });

  it("normalizeMediaRow turns BigInt into numbers and fills missing columns", () => {
    const row = normalizeMediaRow({ id: "x", blobBytes: 12n, width: 3n, createdAt: 5n });
    assert.equal(row.blobBytes, 12);
    assert.equal(row.width, 3);
    assert.equal(row.createdAt, 5);
    assert.equal(row.blobState, "ok");
    assert.equal(row.derivedTextMachine, false);
    assert.equal(normalizeMediaRow(null), null);
  });
});

describe("media store", () => {
  const stores = [];
  after(async () => { for (const store of stores) await store.shutdown().catch(() => {}); });
  const make = (extra = {}) => {
    const base = makeTempDir("media-store-");
    const store = createMediaStore({ baseDbPath: base, resolveIdentity: identity, ...extra });
    stores.push(store);
    return { base, store };
  };

  it("a read on a missing store is empty and creates nothing, not even _media", async () => {
    const { base, store } = make();
    const before = tree(base);
    assert.equal(await store.getRow(AGENT, "11111111-1111-4111-8111-111111111111"), null);
    assert.equal(await store.withReadDb(AGENT, () => "never", "empty"), "empty");
    assert.equal(store.hasStore(AGENT), false);
    assert.deepEqual(tree(base), before);
    assert.equal(existsSync(join(base, "_media")), false);
  });

  it("the first write creates _media/<agent> with its own identity; a rewrite of the same medium replaces the row", async () => {
    const { base, store } = make();
    const first = await store.putRow(AGENT, mediaInput({ blobBytes: 100, blobState: "ok" }));
    assert.equal(first.replaced, false);
    assert.equal(store.hasStore(AGENT), true);
    assert.ok(readdirSync(join(base, "_media", AGENT)).length > 0);
    const second = await store.putRow(AGENT, mediaInput({ blobBytes: 200, text: "Ein Hund", derivedTextSource: "image-description", derivedTextMachine: true }));
    assert.equal(second.id, first.id);
    assert.equal(second.replaced, true);
    const row = await store.getRow(AGENT, first.id);
    assert.equal(row.blobBytes, 200, "int64 columns come back as plain numbers");
    assert.equal(row.text, "Ein Hund");
    assert.equal(row.derivedTextMachine, true);
    assert.equal(row.memoryKind, "media");
    assert.equal(row.sessionKey, "agent:bernd:telegram:direct:42");
    assert.equal(row.hostRef, "media://inbound/abc-123");
    const count = await store.withReadDb(AGENT, async (db) => (await db.table.countRows()), 0);
    assert.equal(count, 1, "no duplicate");
    await store.deleteRow(AGENT, first.id);
    assert.equal(await store.getRow(AGENT, first.id), null);
    await store.deleteRow(AGENT, first.id);
    await assert.rejects(store.withWriteDb(AGENT, db => db.delete(first.id)), /Missing or ambiguous deletion target/);
  });

  it("U2-17 waits for a late media insert and repairs only proven sibling rows", async t => {
    const { TimeoutError } = await import("../lib/with-timeout.js");
    const { store } = make();
    const { id } = await store.putRow(AGENT, mediaInput());
    const original = MemoryDB.prototype.store;
    const mock = t.mock.method(MemoryDB.prototype, "store", async function (entry) {
      throw new TimeoutError("MemoryDB.store", 1, original.call(this, entry));
    });
    await store.putRow(AGENT, mediaInput({ blobBytes: 120 }));
    mock.mock.restore();
    await store.withWriteDb(AGENT, async db => {
      assert.equal(Number(await db.table.countRows()), 1);
      await db.store(buildMediaEntry({ ...mediaInput(), agentId: AGENT }));
    });
    await store.putRow(AGENT, mediaInput({ blobBytes: 130 }));
    assert.equal((await store.getRow(AGENT, id)).blobBytes, 130);
    await store.withWriteDb(AGENT, async db => {
      assert.equal(Number(await db.table.countRows()), 1);
      await db.store(buildMediaEntry({ ...mediaInput({ sessionKey: "agent:bernd:telegram:direct:23" }), agentId: AGENT }));
    });
    await assert.rejects(store.putRow(AGENT, mediaInput()), /Ambiguous media ownership/);
    await store.withWriteDb(AGENT, async db => assert.equal(Number(await db.table.countRows()), 2));
  });

  it("the text base directory sees nothing of the media store (name starts with _)", async () => {
    const { base, store } = make();
    await store.putRow(AGENT, mediaInput());
    assert.ok(readdirSync(base).every((name) => name === "_media" || name.startsWith(".") || name.startsWith("_")), `unexpected entries: ${readdirSync(base)}`);
  });

  it("the store fails closed without an identity, with a text-sized identity, and never opens a legacy store", async () => {
    const none = make({ resolveIdentity: () => null });
    await assert.rejects(none.store.putRow(AGENT, mediaInput()), (error) => error.code === "media_identity_unavailable");
    assert.equal(existsSync(join(none.base, "_media")), false, "a refused write creates nothing");
    const wrongDim = make({ resolveIdentity: () => ({ provider: "openai", model: "text-embedding-3-large", dimension: 3072 }) });
    await assert.rejects(wrongDim.store.putRow(AGENT, mediaInput()), (error) => error.code === "media_identity_dimension");
    const throwing = make({ resolveIdentity: () => { throw new Error("secret detail"); } });
    await assert.rejects(throwing.store.putRow(AGENT, mediaInput()), (error) => error.code === "media_identity_unavailable" && !/secret/.test(error.message));
  });

  it("an open reader sees rows of other handles at once, without reopenReaders", async () => {
    const root = makeTempDir("media-reader-fresh-");
    const one = createMediaStore({ baseDbPath: root, resolveIdentity: identity });
    const other = createMediaStore({ baseDbPath: root, resolveIdentity: identity });
    try {
      assert.equal(await one.withReadDb(AGENT, (db) => db.table.countRows(), 0), 0);
      const first = await other.putRow(AGENT, mediaInput());
      assert.ok(await one.getRow(AGENT, first.id), "the store did not exist at the first read");
      const second = await other.putRow(AGENT, mediaInput({ index: 1 }));
      assert.ok(await one.getRow(AGENT, second.id), "the reader was open before the write");
      assert.equal(await one.withReadDb(AGENT, (db) => db.table.countRows(), 0), 2);
      await other.deleteRow(AGENT, first.id);
      assert.equal(await one.getRow(AGENT, first.id), null);
    } finally {
      await one.shutdown();
      await other.shutdown();
    }
  });

  it("another identity is refused by the stored identity record", async () => {
    const { base, store } = make();
    await store.putRow(AGENT, mediaInput());
    await store.shutdown();
    const other = createMediaStore({ baseDbPath: base, resolveIdentity: () => mediaEmbeddingIdentity({ provider: "local-inference", model: "another-model" }) });
    stores.push(other);
    await assert.rejects(other.putRow(AGENT, mediaInput({ sourceMessageId: "m2" })), (error) => error.code === "EMBEDDING_IDENTITY_MISMATCH");
  });

  it("a closed maintenance gate stops row writes", async () => {
    let closed = false;
    const { base, store } = make({ writeGate: (operation) => { if (closed) throw Object.assign(new Error(`gate ${operation}`), { code: "migration_switching" }); } });
    await store.putRow(AGENT, mediaInput());
    closed = true;
    await assert.rejects(store.putRow(AGENT, mediaInput({ sourceMessageId: "m-later" })), (error) => error.code === "migration_switching");
    assert.equal(await store.withReadDb(AGENT, (db) => db.table.countRows(), 0), 1);
    assert.ok(existsSync(join(base, "_media")));
  });
});

describe("media space", () => {
  const spaces = [];
  after(async () => { for (const space of spaces) await space.shutdown().catch(() => {}); });
  const limits = { blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 10_000_000 } };
  const make = (extra = {}) => {
    const base = makeTempDir("media-space-");
    const space = createMediaSpace({ config: { enabled: true, ...limits }, baseDbPath: base, resolveIdentity: identity, ...extra });
    spaces.push(space);
    return { base, space };
  };

  it("creating the space touches no file; the first medium creates blob and row", async () => {
    const { base, space } = make();
    assert.deepEqual(tree(base), []);
    const bytes = Buffer.from("fake jpeg bytes");
    const written = await space.writeMedium(AGENT, { blob: { bytes, ext: "jpg" }, row: mediaInput() });
    assert.equal(written.blobState, "ok");
    assert.match(written.blobPath, /^blobs\/[0-9a-f]{2}\/[0-9a-f]{64}\.jpg$/);
    const row = await space.store.getRow(AGENT, written.id);
    assert.equal(row.blobPath, written.blobPath);
    assert.equal(row.blobBytes, bytes.length);
    assert.deepEqual(space.readBlob(AGENT, row), bytes);
  });

  it("a closed gate refuses before any blob byte is written, and creates no store", async () => {
    const { base, space } = make({ writeGate: () => { throw Object.assign(new Error("closed"), { code: "migration_switching" }); } });
    await assert.rejects(space.writeMedium(AGENT, { blob: { bytes: Buffer.from("x"), ext: "jpg" }, row: mediaInput() }), (error) => error.code === "migration_switching");
    assert.deepEqual(tree(base), []);
  });

  it("an invalid block is refused with the config path, and the register is per instance", () => {
    assert.throws(() => createMediaSpace({ config: { enabled: true, capture: { mode: "sometimes" } }, baseDbPath: "/nonexistent", resolveIdentity: identity }), /capture\.mode/);
    const a = createMediaSpaceRegister();
    const b = createMediaSpaceRegister();
    a.set({ space: identityId(identity()), switched: true });
    assert.equal(b.get(), null);
    assert.equal(a.isStale(undefined), true);
    assert.equal(a.isStale(identityId(identity())), false);
    assert.equal(a.isStale("other"), true);
    assert.equal(b.isStale("anything"), false);
    assert.equal(a.stamp(), identityId(identity()));
    a.set(null);
    assert.equal(a.stamp(), undefined);
  });
});
