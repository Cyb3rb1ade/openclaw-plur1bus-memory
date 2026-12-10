import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { mediaEmbeddingIdentity, MEDIA_VECTOR_DIM } from "../engine/store/media-db.js";
import { createMediaSpace } from "../lib/media/space.js";
import { createMediaLifecycle, scanFilesForNeedles, mediaArchiveDir } from "../lib/media/delete.js";
import { createSnapshot, restoreSnapshot, compareStoreWithSnapshot, findSnapshotsHoldingMedia, MEDIA_SNAPSHOT_NAMES } from "../lib/snapshot/store-snapshot.js";
import { isMediaRowDeleted, markMediaRowDeleted, pruneMediaSeen } from "../lib/media/queue.js";
import { createMemoryWrite } from "../engine/memory-ops/write.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "bernd";
const MARKER = "GEHEIMER-MARKERTEXT-4711";
const identity = () => mediaEmbeddingIdentity({ provider: "local-inference", model: "embeddinggemma-300m-test", modalities: ["image", "audio"] });
const vector = (seed) => Array.from({ length: MEDIA_VECTOR_DIM }, (_, i) => Math.sin(seed * 7.31 + i * 0.37) / 3);
const sha = (n) => n.toString(16).padStart(64, "0");
const msgId = (n) => `msg-${sha(n)}`;
const input = (n, extra = {}) => ({
  sourceMessageId: msgId(n), index: 0, mediaSha256: sha(n), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm",
  vector: vector(n), mime: "image/jpeg", ...extra,
});

function walk(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (lstatSync(path).isDirectory()) walk(path, acc);
    else acc.push(path);
  }
  return acc;
}

describe("media hard delete (spec v2 12.1)", () => {
  const spaces = [];
  after(async () => { for (const space of spaces) await space.shutdown().catch(() => {}); });

  function setup({ config = {}, spaceExtra = {}, lifeExtra = {} } = {}) {
    const root = makeTempDir("media-delete-");
    const base = join(root, "base");
    const archiveDir = join(root, "archive");
    const workspaceDir = join(root, "ws");
    mkdirSync(base, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    const space = createMediaSpace({
      config: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 10_000_000 }, ...config }, baseDbPath: base, resolveIdentity: identity, ...spaceExtra,
    });
    spaces.push(space);
    const life = createMediaLifecycle({ getSpace: async () => space, baseDbPath: base, lockWaitMs: 0, ...lifeExtra });
    return { root, base, archiveDir, workspaceDir, space, life };
  }
  const put = (env, n, extra = {}, bytes = Buffer.from(`jpeg-bytes-${n}`)) => env.space.writeMedium(AGENT, { blob: { bytes, ext: "jpg" }, row: input(n, extra) });
  const auditLines = (env) => {
    const path = join(env.workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  };
  const dataFiles = (env) => walk(join(env.space.store.mediaRoot, AGENT, "memories.lance")).filter((f) => /[\\/](data|_indices)[\\/]/.test(f));
  const vecBytes = (n) => Buffer.from(new Float32Array(vector(n)).buffer);

  it("deletes archive-first: row, vector and blob are gone, archive and audit exist, other rows are intact", async () => {
    const env = setup();
    const a = await put(env, 1, { text: MARKER, derivedTextSource: "image-description" });
    const b = await put(env, 2);
    const blobFile = join(env.space.blobsFor(AGENT).agentRoot, a.blobPath);
    assert.ok(existsSync(blobFile));
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir, actor: "admin", reason: "test" });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].state, "deleted");
    assert.equal(out.results[0].blob, "removed");
    assert.equal(await env.space.store.getRow(AGENT, a.id), null);
    assert.ok(await env.space.store.getRow(AGENT, b.id));
    assert.equal(existsSync(blobFile), false);
    assert.equal(out.backupPath, null);
    const hits = scanFilesForNeedles(dataFiles(env), [{ key: "text", bytes: Buffer.from(MARKER) }, { key: "vector", bytes: vecBytes(1) }, { key: "id", bytes: Buffer.from(a.id) }]);
    assert.deepEqual([...hits], []);
    const dir = mediaArchiveDir(env.archiveDir, AGENT);
    const entries = readdirSync(dir);
    const json = entries.find((n) => n.endsWith(".json"));
    const record = JSON.parse(readFileSync(join(dir, json), "utf8"));
    assert.equal(record.row.id, a.id);
    assert.equal(record.row.text, MARKER);
    assert.equal(record.row.vector, undefined);
    assert.equal(record.blobNote, "copied");
    assert.deepEqual(readFileSync(join(dir, record.blob.file)), Buffer.from("jpeg-bytes-1"));
    assert.equal(entries.some((n) => n.startsWith("rewrite-backup-")), false);
    const audit = auditLines(env);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].event, "media.deleted");
    assert.equal(audit[0].result, "deleted");
  });

  it("keeps a blob that another row still points to, and does not report the shared text and vector as residue", async () => {
    const env = setup();
    const bytes = Buffer.from("same image sent twice");
    const a = await put(env, 1, { text: MARKER, derivedTextSource: "image-description" }, bytes);
    const b = await put(env, 3, { text: MARKER, derivedTextSource: "image-description", vector: vector(1) }, bytes);
    assert.equal(a.blobPath, b.blobPath);
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.results[0].state, "deleted");
    assert.equal(out.results[0].blob, "kept_shared");
    const row = await env.space.store.getRow(AGENT, b.id);
    assert.deepEqual(env.space.readBlob(AGENT, row), bytes);
  });

  it("a busy optimizer lock gives delete_incomplete and changes nothing", async () => {
    const env = setup({ lifeExtra: { acquireLock: () => ({ acquired: false, path: "x", holder: null }) } });
    const a = await put(env, 1);
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.ok, false);
    assert.equal(out.code, "delete_incomplete");
    assert.equal(out.results[0].reason, "busy");
    assert.equal(out.results[0].changed, false);
    assert.ok(await env.space.store.getRow(AGENT, a.id));
    assert.equal(existsSync(join(env.archiveDir, AGENT, "media")), false);
    assert.equal(auditLines(env).length, 0);
  });

  it("residue in the data files is delete_incomplete (never success); a retry with a real cleanup completes it", async () => {
    const env = setup({ lifeExtra: { optimize: async () => {} } });
    const a = await put(env, 1, { text: MARKER, derivedTextSource: "image-description" });
    await put(env, 2);
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.ok, false);
    assert.equal(out.results[0].state, "delete_incomplete");
    assert.equal(out.results[0].reason, "residue");
    assert.ok(out.results[0].residue.includes("vector"));
    assert.equal(await env.space.store.getRow(AGENT, a.id), null, "logically deleted");
    assert.ok(out.backupPath && existsSync(out.backupPath), "the backup of the remaining rows stays");
    const retry = createMediaLifecycle({ getSpace: async () => env.space, baseDbPath: env.base, lockWaitMs: 0 });
    const done = await retry.retryIncomplete({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(done.ok, true);
    assert.deepEqual(done.completed, [a.id]);
    assert.equal(readdirSync(mediaArchiveDir(env.archiveDir, AGENT)).some((n) => n.startsWith("pending-verify-") || n.startsWith("rewrite-backup-")), false);
  });

  it("an ACL denial answers like a missing row and touches nothing", async () => {
    const env = setup();
    const a = await put(env, 1);
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir, ctx: { agentId: "heisenberg", workspaceAliases: [], workspaceDir: env.workspaceDir } });
    assert.equal(out.results[0].state, "not_found");
    assert.ok(await env.space.store.getRow(AGENT, a.id));
    assert.equal(existsSync(join(env.archiveDir, AGENT, "media")), false);
  });

  it("a closed maintenance gate stops the rewrite: error, row intact", async () => {
    let closed = false;
    const env = setup({ spaceExtra: { writeGate: () => { if (closed) throw Object.assign(new Error("switching"), { code: "migration_switching" }); } } });
    const a = await put(env, 1);
    closed = true;
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.ok, false);
    assert.equal(out.results[0].state, "error");
    closed = false;
    assert.ok(await env.space.store.getRow(AGENT, a.id));
  });

  it("linked forgetting removes every medium of the source message and nothing else; a non-message id deletes nothing", async () => {
    const env = setup();
    const a0 = await put(env, 1, { sourceMessageId: msgId(9), index: 0 });
    const a1 = await put(env, 2, { sourceMessageId: msgId(9), index: 1 });
    const other = await put(env, 3, { sourceMessageId: msgId(8) });
    const out = await env.life.deleteBySourceMessage({ agentId: AGENT, sourceMessageId: msgId(9), archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.deepEqual(out.results.map((r) => r.state), ["deleted", "deleted"]);
    assert.equal(await env.space.store.getRow(AGENT, a0.id), null);
    assert.equal(await env.space.store.getRow(AGENT, a1.id), null);
    assert.ok(await env.space.store.getRow(AGENT, other.id));
    assert.equal(auditLines(env)[0].source, "forget-linked");
    const none = await env.life.deleteBySourceMessage({ agentId: AGENT, sourceMessageId: "x' OR 1=1", archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.deepEqual(none.results, []);
  });

  it("retention: expiresAt comes from storage.retentionDays at capture, purgeExpired sends expired rows through the hard path", async () => {
    const env = setup({ config: { storage: { retentionDays: 7 } } });
    const a = await put(env, 1);
    const row = await env.space.store.getRow(AGENT, a.id);
    assert.ok(row.expiresAt > Date.now() + 6 * 86_400_000 && row.expiresAt < Date.now() + 8 * 86_400_000);
    const plain = setup();
    const p = await put(plain, 1);
    assert.equal((await plain.space.store.getRow(AGENT, p.id)).expiresAt, 0, "default is unlimited");
    const late = createMediaLifecycle({ getSpace: async () => env.space, baseDbPath: env.base, lockWaitMs: 0, now: () => Date.now() + 8 * 86_400_000 });
    const out = await late.purgeExpired({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.selected, 1);
    assert.equal(await env.space.store.getRow(AGENT, a.id), null);
    const unlimited = createMediaLifecycle({ getSpace: async () => plain.space, baseDbPath: plain.base, lockWaitMs: 0, now: () => Date.now() + 900 * 86_400_000 });
    assert.equal((await unlimited.purgeExpired({ agentId: AGENT, archiveDir: plain.archiveDir, workspaceDir: plain.workspaceDir })).selected, 0);
  });

  it("the archive expires after archiveRetentionDays (default 30), entry and blob copy, with an audit entry", async () => {
    const env = setup();
    const a = await put(env, 1);
    await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    const dir = mediaArchiveDir(env.archiveDir, AGENT);
    assert.equal(readdirSync(dir).length, 2);
    const soon = createMediaLifecycle({ getSpace: async () => env.space, baseDbPath: env.base, now: () => Date.now() + 29 * 86_400_000 });
    assert.deepEqual((await soon.pruneArchive({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir })).pruned, []);
    const later = createMediaLifecycle({ getSpace: async () => env.space, baseDbPath: env.base, now: () => Date.now() + 31 * 86_400_000 });
    const out = await later.pruneArchive({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.deepEqual(out.pruned, [a.id]);
    assert.equal(out.retentionDays, 30);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(auditLines(env).at(-1).event, "media.archive.pruned");
  });

  it("a hard delete leaves a tombstone that the seen-marker pruning keeps (the medium is not taken again after 30 days)", async () => {
    const env = setup();
    const a = await put(env, 1);
    assert.equal(isMediaRowDeleted(env.base, AGENT, a.id), false);
    await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(isMediaRowDeleted(env.base, AGENT, a.id), true);
    pruneMediaSeen(env.base, AGENT, { now: Date.now() + 400 * 86_400_000 });
    assert.equal(isMediaRowDeleted(env.base, AGENT, a.id), true, "pruning does not touch the tombstone");
    assert.equal(markMediaRowDeleted(env.base, AGENT, "not-a-row-id"), false);
  });

  it("runCleanup verifies an incomplete delete again (retry in the housekeeping); a pending file is not left behind", async () => {
    const env = setup({ lifeExtra: { optimize: async () => {} } });
    const a = await put(env, 1, { text: MARKER, derivedTextSource: "image-description" });
    await put(env, 2);
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.ok, false);
    const dir = mediaArchiveDir(env.archiveDir, AGENT);
    assert.ok(readdirSync(dir).some((n) => n.startsWith("pending-verify-")));
    const fixed = createMediaLifecycle({ getSpace: async () => env.space, baseDbPath: env.base, lockWaitMs: 0 });
    const cleanup = await fixed.runCleanup({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.deepEqual(cleanup.retry.completed, [a.id]);
    assert.equal(readdirSync(dir).some((n) => n.startsWith("pending-verify-") || n.startsWith("rewrite-backup-")), false);
  });

  it("the archive period also removes pending-verify and rewrite-backup files and blob copies without a readable entry", async () => {
    const env = setup();
    const dir = mediaArchiveDir(env.archiveDir, AGENT);
    writeFileSync(join(dir, "pending-verify-2026-01-01T00-00-00-000Z.json"), JSON.stringify({ rows: [{ id: "x", text: MARKER }] }));
    writeFileSync(join(dir, "rewrite-backup-2026-01-01T00-00-00-000Z.jsonl"), `${MARKER}\n`);
    writeFileSync(join(dir, "2026-01-01T00-00-00-000Z-orphan.blob.jpg"), "bytes");
    writeFileSync(join(dir, "young.blob.jpg"), "bytes");
    const old = new Date(Date.now() - 40 * 86_400_000);
    for (const name of readdirSync(dir).filter((n) => n !== "young.blob.jpg")) utimesSync(join(dir, name), old, old);
    const out = await env.life.pruneArchive({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.ok, true);
    assert.deepEqual(readdirSync(dir), ["young.blob.jpg"]);
    assert.equal(out.pruned.length, 3);
    assert.equal(auditLines(env).at(-1).event, "media.archive.pruned");
  });

  it("orphan blobs without a row go after the grace period; referenced and young ones stay", async () => {
    const env = setup();
    const a = await put(env, 1);
    const blobs = env.space.blobsFor(AGENT);
    const orphan = blobs.put({ bytes: Buffer.from("orphan"), ext: "jpg" });
    const young = blobs.put({ bytes: Buffer.from("young orphan"), ext: "jpg" });
    const old = new Date(Date.now() - 3 * 86_400_000);
    utimesSync(join(blobs.agentRoot, orphan.blobPath), old, old);
    utimesSync(join(blobs.agentRoot, a.blobPath), old, old);
    const out = await env.life.collectOrphanBlobs({ agentId: AGENT, workspaceDir: env.workspaceDir });
    assert.deepEqual(out.removed, [orphan.blobPath]);
    assert.ok(existsSync(join(blobs.agentRoot, a.blobPath)));
    assert.ok(existsSync(join(blobs.agentRoot, young.blobPath)));
  });
});

describe("media snapshots (spec v2 12.3)", () => {
  async function stateWithMedia() {
    const root = makeTempDir("media-snap-");
    const stateDir = join(root, ".openclaw");
    const base = join(stateDir, "memory", "lancedb-namespaced");
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "registry.json"), "{}\n");
    const space = createMediaSpace({ config: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 10_000_000 } }, baseDbPath: base, resolveIdentity: identity });
    const written = await space.writeMedium(AGENT, { blob: { bytes: Buffer.from("snap-bytes"), ext: "jpg" }, row: input(1) });
    await space.shutdown();
    mkdirSync(join(base, ".media-queue", AGENT), { recursive: true });
    writeFileSync(join(base, ".media-queue", AGENT, "job.json"), "{}\n");
    return { stateDir, base, written };
  }
  const files = (dir) => walk(dir).map((p) => p.slice(dir.length + 1));

  it("default snapshot holds _media and .media-queue, its manifest has no excluded key, and the holder finder lists it", async () => {
    const { stateDir, base, written } = await stateWithMedia();
    const snap = await createSnapshot({ stateDir, baseDbPath: base });
    const manifest = JSON.parse(readFileSync(join(snap.dir, "snapshot.json"), "utf8"));
    assert.equal("excluded" in manifest, false);
    assert.ok(manifest.files.some((f) => f.path.startsWith("store/_media/")));
    assert.ok(manifest.files.some((f) => f.path.startsWith("store/.media-queue/")));
    const holders = await findSnapshotsHoldingMedia({ stateDir, agentId: AGENT, blobPaths: [written.blobPath] });
    assert.equal(holders.length, 1);
    assert.deepEqual(holders[0].holds, ["blob", "table"]);
    assert.equal(holders[0].id, snap.id);
  });

  it("excludeStoreNames leaves the media space out, records it, compares unchanged and a restore carries the live media store over", async () => {
    const { stateDir, base } = await stateWithMedia();
    const snap = await createSnapshot({ stateDir, baseDbPath: base, excludeStoreNames: [...MEDIA_SNAPSHOT_NAMES] });
    const manifest = JSON.parse(readFileSync(join(snap.dir, "snapshot.json"), "utf8"));
    assert.deepEqual(manifest.excluded, ["_media", ".media-queue"]);
    assert.equal(manifest.files.some((f) => /^store\/(_media|\.media-queue)\//.test(f.path)), false);
    assert.equal(files(join(snap.dir, "store")).some((p) => p.startsWith("_media")), false);
    assert.deepEqual(await findSnapshotsHoldingMedia({ stateDir, agentId: AGENT }), []);
    assert.equal((await compareStoreWithSnapshot({ stateDir, baseDbPath: base, id: snap.id })).unchanged, true);
    const before = files(join(base, "_media"));
    const restored = await restoreSnapshot({ stateDir, baseDbPath: base, id: snap.id });
    assert.deepEqual([...restored.carriedOver].sort(), [".media-queue", "_media"]);
    assert.deepEqual(files(join(base, "_media")), before);
    assert.ok(existsSync(join(base, ".media-queue", AGENT, "job.json")));
  });

  it("an invalid excluded name is refused", async () => {
    const { stateDir, base } = await stateWithMedia();
    await assert.rejects(createSnapshot({ stateDir, baseDbPath: base, excludeStoreNames: ["../x"] }), /invalid store entry name/);
  });
});

describe("MemoryOps.forget with the media space", () => {
  const ctx = { agentId: AGENT, userPrincipal: "u1" };
  const make = (extra = {}, card = null) => createMemoryWrite({
    opsContext: { resolve: async () => ({ agentId: AGENT, memoryCtx: ctx, workspaceDir: "/nonexistent-w", archiveDir: "/nonexistent-a" }), assertOpen() {} },
    memoryDbAdapter: { getCard: async () => card },
    baseDbPath: "/b", pool: {}, sharedMemoryPool: {}, embeddings: {}, logger: null, ...extra,
  });
  const id = "11111111-1111-4111-8111-111111111111";

  it("a media id is hard-deleted through the lifecycle and listed with its snapshots", async () => {
    const calls = [];
    const lifecycle = { deleteMedia: async (p) => { calls.push(p); return { ok: true, results: [{ id, state: "deleted", blob: "removed" }], snapshots: [{ id: "plur1bus-x" }] }; } };
    const result = await make({ getMediaLifecycle: async () => lifecycle, mediaSnapshots: () => ({ stateDir: "/s" }) }).forget(id, {}, {});
    assert.equal(result.id, id);
    assert.equal(result.archived, true);
    assert.deepEqual(result.media.snapshots, [{ id: "plur1bus-x" }]);
    assert.equal(calls[0].source, "forget");
    assert.deepEqual(calls[0].snapshots, { stateDir: "/s" });
  });

  it("an incomplete media delete is reported as a storage error, not as success", async () => {
    const lifecycle = { deleteMedia: async () => ({ ok: false, results: [{ id, state: "delete_incomplete" }] }) };
    await assert.rejects(make({ getMediaLifecycle: async () => lifecycle }).forget(id, {}, {}), /not completely deleted/);
  });

  it("without the media dependency an unknown id behaves as before (no media call)", async () => {
    await assert.rejects(make().forget(id, {}, {}), (error) => error?.code !== undefined || error instanceof Error);
  });

  it("a text forget also forgets the media of the same source message; a failure there never fails the text forget", async () => {
    const card = { id, status: "active", agentId: AGENT, scope: "agent-private", sourceMessageId: msgId(5) };
    const dir = makeTempDir("media-forget-linked-");
    const calls = [];
    const lifecycle = { deleteBySourceMessage: async (p) => { calls.push(p); throw new Error("boom"); } };
    const write = createMemoryWrite({
      opsContext: { resolve: async () => ({ agentId: AGENT, memoryCtx: { ...ctx, workspaceDir: dir }, workspaceDir: dir, archiveDir: join(dir, "archive") }), assertOpen() {} },
      memoryDbAdapter: { getCard: async () => card, tombstoneCard: async () => ({}) },
      baseDbPath: "", pool: {}, sharedMemoryPool: {}, embeddings: {}, logger: null, getMediaLifecycle: async () => lifecycle,
    });
    const result = await write.forget(id, {}, {});
    assert.equal(result.id, id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sourceMessageId, msgId(5));
    assert.deepEqual(result.media, { ok: false, deleted: 0, snapshots: [] });
  });
});
