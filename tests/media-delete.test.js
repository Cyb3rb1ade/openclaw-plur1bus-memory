import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { buildMediaEntry, mediaEmbeddingIdentity, mediaRowId, MEDIA_VECTOR_DIM } from "../engine/store/media-db.js";
import { createMediaSpace } from "../lib/media/space.js";
import { createMediaLifecycle, scanFilesForNeedles, mediaArchiveDir } from "../lib/media/delete.js";
import { createSnapshot, restoreSnapshot, compareStoreWithSnapshot, findSnapshotsHoldingMedia, MEDIA_SNAPSHOT_NAMES } from "../lib/snapshot/store-snapshot.js";
import { isMediaJobDeleted, isMediaRowDeleted, markMediaRowDeleted, mediaJobId, pruneMediaSeen } from "../lib/media/queue.js";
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

  it("a hard delete also leaves the job-id tombstone intake checks (the index is found from the row id)", async () => {
    const env = setup();
    const a = await put(env, 1, {}, Buffer.from("x1"));
    const b = await env.space.writeMedium(AGENT, { blob: { bytes: Buffer.from("x2"), ext: "jpg" }, row: input(1, { index: 3, mediaSha256: sha(21) }) });
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id, b.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.ok, true);
    assert.equal(isMediaJobDeleted(env.base, AGENT, mediaJobId(AGENT, msgId(1), 0)), true);
    assert.equal(isMediaJobDeleted(env.base, AGENT, mediaJobId(AGENT, msgId(1), 3)), true);
    assert.equal(isMediaJobDeleted(env.base, AGENT, mediaJobId(AGENT, msgId(1), 1)), false);
  });

  it("a rewrite that failed everywhere leaves nothing for the retry to delete later: runCleanup keeps the row", async () => {
    let closed = false;
    const env = setup({ spaceExtra: { writeGate: () => { if (closed) throw Object.assign(new Error("switching"), { code: "migration_switching" }); } } });
    const a = await put(env, 1);
    closed = true;
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.results[0].changed, false);
    assert.equal(readdirSync(mediaArchiveDir(env.archiveDir, AGENT)).some((n) => n.startsWith("pending-verify-")), false, "the write-ahead record of an unchanged row is dropped");
    closed = false;
    await env.life.runCleanup({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.ok(await env.space.store.getRow(AGENT, a.id), "housekeeping never deletes a row it was not asked to");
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

  it("a failing audit entry makes the delete report code storage (the rows are gone, the log is not)", async () => {
    const env = setup();
    const a = await put(env, 1);
    writeFileSync(join(env.workspaceDir, ".adaptive-learning"), "in the way"); // the audit directory cannot be created
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.ok, false);
    assert.equal(out.code, "storage");
    assert.equal(out.results[0].state, "deleted");
  });

  it("removeLegacyTables is refused while the legacy room is the active one (no register)", async () => {
    const env = setup();
    await put(env, 1);
    const out = await env.life.removeLegacyTables({ agentId: AGENT, workspaceDir: env.workspaceDir });
    assert.deepEqual([out.ok, out.code], [false, "legacy_in_use"]);
    assert.ok(existsSync(join(env.base, "_media", AGENT, "memories.lance")));
  });

  it("an old orphan blob that a new row reuses is not collected: the write renews its age (13a-1)", async () => {
    const env = setup();
    const blobs = env.space.blobsFor(AGENT);
    const bytes = Buffer.from("same bytes as the new image");
    const orphan = blobs.put({ bytes, ext: "jpg" });
    const file = join(blobs.agentRoot, orphan.blobPath);
    const old = new Date(Date.now() - 3 * 86_400_000);
    utimesSync(file, old, old);
    const row = await put(env, 1, {}, bytes);
    assert.equal(row.blobPath, orphan.blobPath);
    assert.ok(Date.now() - lstatSync(file).mtimeMs < 60_000, "put renewed the mtime of the existing file");
    const out = await env.life.collectOrphanBlobs({ agentId: AGENT, workspaceDir: env.workspaceDir });
    assert.deepEqual(out.removed, []);
    assert.deepEqual(env.space.readBlob(AGENT, await env.space.store.getRow(AGENT, row.id)), bytes);
  });

  it("a tombstone that cannot be written leaves the row delete_incomplete; the retry writes the row and job tombstones even though the row is gone (13a-2)", async () => {
    const env = setup();
    const a = await put(env, 1);
    mkdirSync(join(env.base, ".media-queue", AGENT), { recursive: true });
    writeFileSync(join(env.base, ".media-queue", AGENT, "deleted"), "in the way"); // the tombstone directory cannot be created
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [a.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.ok, false);
    assert.equal(out.results[0].state, "delete_incomplete");
    assert.equal(out.results[0].reason, "tombstone_failed");
    assert.equal(await env.space.store.getRow(AGENT, a.id), null, "the row itself is gone");
    assert.equal(isMediaRowDeleted(env.base, AGENT, a.id), false);
    assert.ok(readdirSync(mediaArchiveDir(env.archiveDir, AGENT)).some((n) => n.startsWith("pending-verify-")), "the pending record stays");
    const blocked = await env.life.retryIncomplete({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(blocked.ok, false, "still cannot write the tombstone");
    rmSync(join(env.base, ".media-queue", AGENT, "deleted"));
    const done = await env.life.retryIncomplete({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(done.completed, [a.id]);
    assert.equal(isMediaRowDeleted(env.base, AGENT, a.id), true);
    assert.equal(isMediaJobDeleted(env.base, AGENT, mediaJobId(AGENT, msgId(1), 0)), true);
  });

  it("N55-B-12: the retry removes the blob copy the delete could not remove, and keeps one another row uses", async () => {
    let locked = true;
    const env = setup({ spaceExtra: { writeGate: (op) => { if (locked && op === "media-blob-remove") throw Object.assign(new Error("busy"), { code: "EBUSY" }); } } });
    const args = { agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir };
    const alone = await put(env, 1);
    const shared = await put(env, 2);
    const file = (row) => join(env.space.blobsFor(AGENT).agentRoot, row.blobPath);
    const out = await env.life.deleteMedia({ ...args, ids: [alone.id, shared.id] });
    assert.deepEqual(out.results.map((row) => row.reason), ["blob_remove_failed", "blob_remove_failed"]);
    const user = await put(env, 3, {}, Buffer.from("jpeg-bytes-2"));
    assert.equal(user.blobPath, shared.blobPath);
    const blocked = await env.life.retryIncomplete(args);
    assert.deepEqual([blocked.ok, blocked.stillIncomplete, blocked.completed], [false, [alone.id], [shared.id]]);
    assert.ok(existsSync(file(alone)));
    locked = false;
    const done = await env.life.retryIncomplete(args);
    assert.deepEqual([done.ok, done.completed], [true, [alone.id]]);
    assert.equal(existsSync(file(alone)), false);
    assert.ok(existsSync(file(user)));
  });

  it("N60-C-4: snapshots that cannot be read are reported as unknown, not as none", async () => {
    const env = setup();
    const args = { agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir };
    const snapshots = { stateDir: makeTempDir("media-delete-state-"), snapshotsDir: join(env.workspaceDir, "snapshots") };
    const known = await put(env, 1);
    assert.deepEqual((await env.life.deleteMedia({ ...args, ids: [known.id], snapshots })).snapshots, []);
    writeFileSync(snapshots.snapshotsDir, "not a directory");
    const unknown = await put(env, 2);
    const out = await env.life.deleteMedia({ ...args, ids: [unknown.id], snapshots });
    assert.deepEqual([out.ok, out.snapshots], [true, null]);
  });

  it("the retry searches the text and the summary of a row separately (13a-3)", async () => {
    const TEXT = "DERIVED-TEXT-MARKER-0001";
    const SUMMARY = "SUMMARY-MARKER-ONLY-0002";
    let real = false;
    const env = setup({ lifeExtra: { optimize: async (db, cutoff) => { if (real) await db.table.optimize({ cleanupOlderThan: cutoff }); } } });
    const entryWithSummary = async (n, summary, extra = {}) => {
      const entry = buildMediaEntry({ ...input(n, extra), agentId: AGENT });
      return env.space.store.withWriteDb(AGENT, (db) => db.store({ ...entry, summary }));
    };
    await entryWithSummary(1, SUMMARY, { text: TEXT, derivedTextSource: "image-description" });
    const row = { id: mediaRowId({ sourceMessageId: msgId(1), index: 0, mediaSha256: sha(1) }) };
    const out = await env.life.deleteMedia({ agentId: AGENT, ids: [row.id], archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.results[0].state, "delete_incomplete", "the no-op optimizer leaves text and summary in the data files");
    // Another row now holds the summary legitimately: only the text of the deleted row is proof of residue.
    await entryWithSummary(2, SUMMARY);
    real = true;
    const done = await env.life.retryIncomplete({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.deepEqual(done.completed, [row.id]);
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
    assert.deepEqual(manifest.excluded, ["_media", ".media-queue", "_media-reembedding"]);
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
    opsContext: { resolve: async () => ({ agentId: AGENT, memoryCtx: ctx, workspaceDir: "/nonexistent-w", archiveDir: "/nonexistent-a", decidedBy: { actor: "principal:agent", actorType: "human" } }), assertOpen() {} },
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
      opsContext: { resolve: async () => ({ agentId: AGENT, memoryCtx: { ...ctx, workspaceDir: dir }, workspaceDir: dir, archiveDir: join(dir, "archive"), decidedBy: { actor: "principal:agent", actorType: "human" } }), assertOpen() {} },
      memoryDbAdapter: { getCard: async () => card, tombstoneCard: async () => ({}) },
      baseDbPath: "", pool: {}, sharedMemoryPool: {}, embeddings: {}, logger: null, getMediaLifecycle: async () => lifecycle,
    });
    const result = await write.forget(id, {}, {});
    assert.equal(result.id, id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].sourceMessageId, msgId(5));
    assert.deepEqual(result.media, { ok: false, deleted: 0, snapshots: null });
  });
});

describe("media hard delete over generations (design 4.4 and 4.5)", async () => {
  const { fingerprintForProfile, normalizeProfile } = await import("../lib/local-inference/profiles.js");
  const { embeddingFingerprintId } = await import("../lib/reembedding/fingerprint.js");
  const { createLanceGenerationBackend } = await import("../lib/reembedding/lance-backend.js");
  const { createMigrationStateStore } = await import("../lib/reembedding/state-store.js");
  const { identityId } = await import("../lib/providers/embedding-identity.js");
  const { mediaIdentityFromFingerprint } = await import("../lib/media/reembed.js");
  const { LEGACY_MEDIA_GENERATION, mediaRegisterPaths, writeRegister } = await import("../lib/media/generation-register.js");
  const { readDeletedSincePlan, readRemovedSincePlan, recordDeletedSincePlan } = await import("../lib/media/deleted-since-plan.js");
  const { readRemovals } = await import("../lib/tombstone.js");

  const mkProfile = (id, ch) => normalizeProfile({ id, model: `gemma-${id}`, backend: "llama-server", dimensions: MEDIA_VECTOR_DIM, artifactSha256: ch.repeat(64), media: { modalities: ["image", "audio"] } });
  const OLD = mkProfile("media-old", "a");
  const NEW = mkProfile("media-new", "b");
  const NEW2 = mkProfile("media-newer", "c");
  const identityOfProfile = (p) => mediaIdentityFromFingerprint(fingerprintForProfile(p));
  const entryOf = (p, generation) => {
    const fingerprint = fingerprintForProfile(p);
    return { generation, fingerprintId: embeddingFingerprintId(fingerprint), fingerprint: JSON.parse(JSON.stringify(fingerprint)), identityId: identityId(identityOfProfile(p)), dimensions: MEDIA_VECTOR_DIM, migrationId: "media-m1", since: 1 };
  };
  const retainedOf = (p, generation, role) => {
    const { fingerprintId, fingerprint, identityId: id } = entryOf(p, generation);
    return { generation, role, fingerprintId, fingerprint, identityId: id, migrationId: "media-m1", strandedRows: 0, discardPending: false, discarding: false };
  };
  const spaces = [];
  after(async () => { for (const space of spaces) await space.shutdown().catch(() => {}); });
  const openSpace = (base, resolveIdentity) => {
    const space = createMediaSpace({ config: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 10_000_000 } }, baseDbPath: base, resolveIdentity });
    spaces.push(space);
    return space;
  };
  const writeIn = (space, n, extra = {}, bytes = Buffer.from(`jpeg-bytes-${n}`)) => space.writeMedium(AGENT, { blob: { bytes, ext: "jpg" }, row: input(n, extra) });

  /**
   * Legacy store (rows 1 and 2), generation A (active, row 1 again and row 3), register: A active, legacy previous.
   * Row 2 stands only in the legacy store (stranded), row 1 in both, row 3 only in A.
   */
  async function fixture({ extraTarget = false, secondRegister = true, pinLegacyFirst = false } = {}) {
    const root = makeTempDir("media-delete-gen-");
    const base = join(root, "base");
    const archiveDir = join(root, "archive");
    const workspaceDir = join(root, "ws");
    mkdirSync(base, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    const legacy = openSpace(base, () => identityOfProfile(OLD));
    const rows = { both: await writeIn(legacy, 1, { text: MARKER, derivedTextSource: "image-description" }), stranded: await writeIn(legacy, 2, { text: "STRANDED-TEXT-ONLY-IN-OLD", derivedTextSource: "image-description" }) };
    await legacy.shutdown();
    const stateRoot = mediaRegisterPaths(base).stateRoot;
    mkdirSync(stateRoot, { recursive: true });
    const backend = createLanceGenerationBackend({ stateRoot, activeRoot: join(base, "_media"), activeGeneration: LEGACY_MEDIA_GENERATION, activeFingerprint: fingerprintForProfile(OLD) });
    const tables = (await backend.inventoryActiveGeneration())[0].tables;
    const gens = extraTarget ? [["generation-media-a", NEW], ["generation-media-b", NEW2]] : [["generation-media-a", NEW]];
    for (const [generation, profile] of gens) {
      await backend.createQuarantinedGeneration({ generation, fingerprintId: embeddingFingerprintId(fingerprintForProfile(profile)), dimensions: MEDIA_VECTOR_DIM, tables, identity: identityOfProfile(profile), space: "media" });
    }
    await backend.close();
    let epoch = 0;
    const register = (activeProfile, generation, retained) => {
      const written = writeRegister({ baseDbPath: base, expectedEpoch: epoch, active: entryOf(activeProfile, generation), retained });
      epoch = written.epoch;
    };
    if (extraTarget) {
      // Put a row into generation B (it is active for a moment), then make A active again: B stays on disk as an open target.
      register(NEW2, "generation-media-b", []);
      const b = openSpace(base, () => null);
      rows.target = await writeIn(b, 1, { text: MARKER, derivedTextSource: "image-description" });
      await b.shutdown();
    }
    let pre = null;
    if (pinLegacyFirst) {
      pre = openSpace(base, () => identityOfProfile(OLD));
      await pre.store.getRow(AGENT, rows.both.id); // first access: the room is pinned now
    }
    register(NEW, "generation-media-a", [retainedOf(OLD, LEGACY_MEDIA_GENERATION, "previous")]);
    const active = openSpace(base, () => null);
    rows.activeOnly = await writeIn(active, 3);
    await writeIn(active, 1, { text: MARKER, derivedTextSource: "image-description" });
    const life = createMediaLifecycle({ getSpace: async () => active, baseDbPath: base, lockWaitMs: 0 });
    return { root, base, archiveDir, workspaceDir, active, life, rows, stateRoot, pre };
  }
  const base_ = (env) => ({ agentId: AGENT, archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
  const inView = (env, role, id) => env.active.store.views({ includeTargets: true, includeLegacy: true }).find((v) => v.role === role).getRow(AGENT, id);
  const blobFile = (env, row) => join(env.active.blobsFor(AGENT).agentRoot, row.blobPath);
  const audits = (env) => {
    const path = join(env.workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  };

  it("a delete reaches the row in the active view and in the retained one; archive once, audit once with the view count", async () => {
    const env = await fixture();
    assert.ok(await inView(env, "previous", env.rows.both.id));
    const out = await env.life.deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.equal(out.ok, true);
    assert.equal(out.results[0].state, "deleted");
    assert.equal(await inView(env, "active", env.rows.both.id), null);
    assert.equal(await inView(env, "previous", env.rows.both.id), null);
    assert.equal(existsSync(blobFile(env, env.rows.both)), false, "the shared blob goes once no view names it");
    assert.equal(readdirSync(mediaArchiveDir(env.archiveDir, AGENT)).filter((n) => n.endsWith(".json")).length, 1, "one archive entry");
    const entries = audits(env);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].views, 2);
    assert.ok(await inView(env, "active", env.rows.activeOnly.id), "other rows stay");
    assert.ok(await inView(env, "previous", env.rows.stranded.id), "other rows of the old generation stay");
  });

  it("a row left behind in the retained generation can be deleted by id; a row of the active view keeps its own blob", async () => {
    const env = await fixture();
    assert.equal(await env.active.store.getRow(AGENT, env.rows.stranded.id), null, "not visible in the active view");
    const out = await env.life.deleteMedia({ ...base_(env), ids: [env.rows.stranded.id] });
    assert.equal(out.results[0].state, "deleted");
    assert.equal(await inView(env, "previous", env.rows.stranded.id), null);
    assert.equal(existsSync(blobFile(env, env.rows.stranded)), false);
    assert.ok(existsSync(blobFile(env, env.rows.activeOnly)));
  });

  it("removeBlob runs after the rewrites with a recomputed keepPaths: a blob that a row of another id still names stays", async () => {
    const env = await fixture();
    const bytes = Buffer.from("same bytes in two rows");
    const shared = await writeIn(env.active, 7, {}, bytes);
    const twin = await writeIn(env.active, 8, {}, bytes);
    assert.equal(shared.blobPath, twin.blobPath);
    const out = await env.life.deleteMedia({ ...base_(env), ids: [shared.id] });
    assert.equal(out.results[0].blob, "kept_shared");
    assert.ok(existsSync(blobFile(env, twin)));
  });

  it("the pause is held while rows and blobs are removed (the worker cannot write in between)", async () => {
    const env = await fixture();
    const events = [];
    const life = createMediaLifecycle({
      getSpace: async () => env.active, baseDbPath: env.base, lockWaitMs: 0,
      withWorkerPaused: async (agentId, fn) => { events.push("pause"); try { return await fn(); } finally { events.push("resume"); } },
    });
    const out = await life.deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.equal(out.ok, true);
    assert.deepEqual(events, ["pause", "resume"], "one pause around rewrites and blob removal");
    assert.equal(existsSync(blobFile(env, env.rows.both)), false);
  });

  it("an open target generation on disk is a view too: the delete reaches it, with its data files checked", async () => {
    const env = await fixture({ extraTarget: true });
    const targets = env.active.store.views({ includeTargets: true }).filter((v) => v.role === "target");
    assert.equal(targets.length, 1);
    assert.ok(await targets[0].getRow(AGENT, env.rows.both.id));
    const out = await env.life.deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.equal(out.ok, true);
    assert.equal(await targets[0].getRow(AGENT, env.rows.both.id), null);
    assert.equal(audits(env)[0].views, 3);
    const targetFiles = walk(join(targets[0].tablesRoot(), AGENT, "memories.lance")).filter((f) => /[\\/](data|_indices)[\\/]/.test(f));
    assert.deepEqual([...scanFilesForNeedles(targetFiles, [{ key: "id", bytes: Buffer.from(env.rows.both.id) }, { key: "text", bytes: Buffer.from(MARKER) }])], []);
  });

  it("pending needles and the pending record are per view (viewId:kind:id); the pending file exists before the rewrite", async () => {
    const env = await fixture();
    let pendingBeforeRewrite = null;
    const life = createMediaLifecycle({
      getSpace: async () => env.active, baseDbPath: env.base, lockWaitMs: 0, optimize: async () => {},
      withWorkerPaused: async (agentId, fn) => {
        pendingBeforeRewrite = readdirSync(mediaArchiveDir(env.archiveDir, AGENT)).filter((n) => n.startsWith("pending-verify-"));
        return fn();
      },
    });
    const out = await life.deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.equal(pendingBeforeRewrite.length, 1, "write-ahead: the record is there before the first row goes");
    assert.equal(out.results[0].state, "delete_incomplete", "the no-op optimizer leaves residue in the data files");
    assert.equal(out.results[0].reason, "residue");
    const dir = mediaArchiveDir(env.archiveDir, AGENT);
    const record = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((n) => n.startsWith("pending-verify-"))), "utf8"));
    assert.equal(record.schema, "plur1bus.media-pending/2");
    assert.deepEqual(record.rows[0].views.map((v) => v.view).sort(), ["generation-active", "generation-media-a"]);
    assert.equal(JSON.stringify(record).includes("vector"), false, "never a vector in the pending file");
    // retryIncomplete checks every view and completes with the real cleanup.
    const done = await env.life.retryIncomplete(base_(env));
    assert.equal(done.ok, true);
    assert.deepEqual(done.completed, [env.rows.both.id]);
    assert.equal(readdirSync(dir).some((n) => n.startsWith("pending-verify-")), false);
  });

  it("retryIncomplete reports a row incomplete while any single view still shows residue, and finishes a rewrite that crashed after the write-ahead record", async () => {
    const env = await fixture();
    const dir = mediaArchiveDir(env.archiveDir, AGENT);
    // Simulate the crash: the pending record exists, no row was removed.
    writeFileSync(join(dir, "pending-verify-crash.json"), JSON.stringify({
      schema: "plur1bus.media-pending/2", agentId: AGENT,
      rows: [{ id: env.rows.both.id, text: MARKER, summary: "", views: [{ view: "generation-media-a", text: MARKER, summary: "" }, { view: "generation-active", text: MARKER, summary: "" }] }],
    }));
    const out = await env.life.retryIncomplete(base_(env));
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(await inView(env, "active", env.rows.both.id), null);
    assert.equal(await inView(env, "previous", env.rows.both.id), null);
    assert.equal(existsSync(join(dir, "pending-verify-crash.json")), false);
  });

  it("retryIncomplete keeps a row incomplete and its pending record while a single view still shows residue (13a-12)", async () => {
    const env = await fixture();
    const make = (optimize) => createMediaLifecycle({ getSpace: async () => env.active, baseDbPath: env.base, lockWaitMs: 0, optimize });
    const first = await make(async () => {}).deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.equal(first.results[0].state, "delete_incomplete");
    const dir = mediaArchiveDir(env.archiveDir, AGENT);
    const pending = () => readdirSync(dir).filter((n) => n.startsWith("pending-verify-"));
    assert.equal(pending().length, 1);
    // A cleanup that works only for the generation A: the legacy view still shows the residue.
    const oneView = make(async (db, cutoff) => { if (String(db.dbPath).includes("generation-media-a")) await db.table.optimize({ cleanupOlderThan: cutoff }); });
    const partial = await oneView.retryIncomplete(base_(env));
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.stillIncomplete, [env.rows.both.id]);
    assert.deepEqual(partial.completed, []);
    assert.equal(pending().length, 1, "the pending record stays");
    const record = JSON.parse(readFileSync(join(dir, pending()[0]), "utf8"));
    assert.deepEqual(record.rows.map((r) => r.id), [env.rows.both.id]);
    const done = await make(null).retryIncomplete(base_(env));
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(pending().length, 0);
  });

  it("collectOrphanBlobs takes the union of all views: the blob of a row left behind in a kept generation survives, a true orphan goes", async () => {
    const env = await fixture({ extraTarget: true });
    const orphanRel = `blobs/ff/${"f".repeat(64)}.jpg`;
    const orphanFile = join(env.active.blobsFor(AGENT).agentRoot, orphanRel);
    mkdirSync(join(env.active.blobsFor(AGENT).agentRoot, "blobs", "ff"), { recursive: true });
    writeFileSync(orphanFile, "orphan");
    const out = await env.life.collectOrphanBlobs({ agentId: AGENT, workspaceDir: env.workspaceDir, graceMs: 0 });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual(out.removed, [orphanRel]);
    assert.ok(existsSync(blobFile(env, env.rows.stranded)), "referenced only by the retained generation");
    assert.ok(existsSync(blobFile(env, env.rows.activeOnly)));
  });

  it("purgeExpired looks at the active view only: an expired row left behind in a kept generation is not selected (B1-13-4)", async () => {
    const env = await fixture();
    const past = Date.now() - 10_000;
    const legacyView = env.active.store.views().find((v) => v.role === "previous");
    await legacyView.withWriteDb(AGENT, async (db) => {
      await db.init();
      const raw = await db.table.query().where(`id = '${env.rows.stranded.id}'`).toArray();
      assert.equal(raw.length, 1);
      await db.table.update({ where: `id = '${env.rows.stranded.id}'`, values: { expiresAt: past } });
    });
    await legacyView.reopenReaders();
    const activeExpired = await writeIn(env.active, 9, { expiresAt: past });
    const out = await env.life.purgeExpired(base_(env));
    assert.deepEqual(out.results.map((r) => r.id), [activeExpired.id].filter((id) => out.results.some((r) => r.id === id)));
    assert.equal(out.selected, 1);
    assert.ok(await inView(env, "previous", env.rows.stranded.id), "the kept generation's row is untouched");
  });

  it("purgeExpired selects from the register's active view, not from the pinned root: after the register moved (before a restart) kept rows are still out", async () => {
    const env = await fixture();
    const past = Date.now() - 10_000;
    const kept = env.active.store.views().find((v) => v.role === "previous");
    await kept.withWriteDb(AGENT, async (db) => {
      await db.init();
      await db.table.update({ where: `id = '${env.rows.stranded.id}'`, values: { expiresAt: past } });
    });
    await kept.reopenReaders();
    // The register switches back: the legacy room is active again, generation A is the kept one. The space still has A pinned.
    const { readRegister } = await import("../lib/media/generation-register.js");
    const current = readRegister({ baseDbPath: env.base });
    writeRegister({ baseDbPath: env.base, expectedEpoch: current.epoch, active: entryOf(OLD, LEGACY_MEDIA_GENERATION), retained: [retainedOf(NEW, "generation-media-a", "rolledBack")] });
    const out = await env.life.purgeExpired(base_(env));
    assert.deepEqual(out.results.map((r) => r.id), [env.rows.stranded.id], "the legacy room is active now: its expired row is selected");
    // And the other way round: a row that is expired only in the kept generation is not selected.
    const env2 = await fixture();
    const view = env2.active.store.views().find((v) => v.role === "active");
    await view.withWriteDb(AGENT, async (db) => {
      await db.init();
      await db.table.update({ where: `id = '${env2.rows.activeOnly.id}'`, values: { expiresAt: past } });
    });
    await view.reopenReaders();
    const reg = readRegister({ baseDbPath: env2.base });
    writeRegister({ baseDbPath: env2.base, expectedEpoch: reg.epoch, active: entryOf(OLD, LEGACY_MEDIA_GENERATION), retained: [retainedOf(NEW, "generation-media-a", "rolledBack")] });
    const none = await env2.life.purgeExpired(base_(env2));
    assert.equal(none.selected, 0, "the expired row stands in the kept generation only");
    assert.ok(await view.getRow(AGENT, env2.rows.activeOnly.id));
  });

  it("a damaged manifest of the active generation stops the delete at the register (media_register_invalid) and the orphan collection", async () => {
    const env = await fixture();
    writeFileSync(join(env.stateRoot, "generations", "generation-media-a", "generation.json"), "{broken");
    await assert.rejects(env.life.deleteMedia({ ...base_(env), ids: [env.rows.stranded.id] }), (error) => error?.code === "media_register_invalid");
    const orphans = await env.life.collectOrphanBlobs({ agentId: AGENT, workspaceDir: env.workspaceDir, graceMs: 0 }).catch((error) => ({ ok: false, error }));
    assert.equal(orphans.ok, false);
    assert.ok(existsSync(blobFile(env, env.rows.stranded)));
  });

  describe("a retained generation in deleteViews (13a-6)", () => {
    async function withRetainedB() {
      const env = await fixture({ extraTarget: true });
      const { readRegister } = await import("../lib/media/generation-register.js");
      const current = readRegister({ baseDbPath: env.base });
      writeRegister({ baseDbPath: env.base, expectedEpoch: current.epoch, active: entryOf(NEW, "generation-media-a"), retained: [retainedOf(OLD, LEGACY_MEDIA_GENERATION, "previous"), retainedOf(NEW2, "generation-media-b", "rolledBack")] });
      return env;
    }
    const roles = (env) => env.active.store.views({ includeTargets: true }).map((view) => `${view.generation}:${view.role}`);

    it("exists but its manifest is damaged: the delete throws and removes nothing", async () => {
      const env = await withRetainedB();
      assert.ok(roles(env).includes("generation-media-b:rolledBack"));
      writeFileSync(join(env.stateRoot, "generations", "generation-media-b", "generation.json"), "{broken");
      await assert.rejects(env.life.deleteMedia({ ...base_(env), ids: [env.rows.activeOnly.id] }));
      assert.ok(await inView(env, "active", env.rows.activeOnly.id), "nothing was removed");
      const orphans = await env.life.collectOrphanBlobs({ agentId: AGENT, workspaceDir: env.workspaceDir, graceMs: 0 }).catch((error) => ({ ok: false, error }));
      assert.equal(orphans.ok, false);
    });

    it("its directory is gone: the view drops out and the delete goes on", async () => {
      const env = await withRetainedB();
      rmSync(join(env.stateRoot, "generations", "generation-media-b"), { recursive: true, force: true });
      const out = await env.life.deleteMedia({ ...base_(env), ids: [env.rows.activeOnly.id] });
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(out.results[0].state, "deleted");
      assert.equal(await inView(env, "active", env.rows.activeOnly.id), null);
    });
  });

  it("a hard delete works while an unmanaged legacy table with an older identity is on disk (13a-4)", async () => {
    const env = await fixture();
    const { readRegister } = await import("../lib/media/generation-register.js");
    const current = readRegister({ baseDbPath: env.base });
    // The legacy room left the register (discarded, its tables not removed yet); the bridge identity is the new one.
    writeRegister({ baseDbPath: env.base, expectedEpoch: current.epoch, active: entryOf(NEW, "generation-media-a"), retained: [] });
    const space = openSpace(env.base, () => identityOfProfile(NEW));
    const life = createMediaLifecycle({ getSpace: async () => space, baseDbPath: env.base, lockWaitMs: 0 });
    const legacyView = () => space.store.views({ includeLegacy: true }).find((view) => view.role === "legacy");
    assert.ok(await legacyView().getRow(AGENT, env.rows.stranded.id), "the stranded row is readable through the legacy view");
    const out = await life.deleteMedia({ ...base_(env), ids: [env.rows.stranded.id, env.rows.activeOnly.id] });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual(out.results.map((r) => r.state), ["deleted", "deleted"]);
    assert.equal(await legacyView().getRow(AGENT, env.rows.stranded.id), null);
    assert.equal(await space.store.getRow(AGENT, env.rows.activeOnly.id), null);
  });

  it("deleteBySourceMessage reaches the media of a source message in every view", async () => {
    const env = await fixture();
    const out = await env.life.deleteBySourceMessage({ agentId: AGENT, sourceMessageId: msgId(2), archiveDir: env.archiveDir, workspaceDir: env.workspaceDir });
    assert.equal(out.results.length, 1);
    assert.equal(out.results[0].state, "deleted");
    assert.equal(await inView(env, "previous", env.rows.stranded.id), null);
  });

  it("while a migration is open the deleted ids go into deleted-since-plan before the delete; without one nothing is written", async () => {
    const env = await fixture({ secondRegister: false });
    assert.equal(existsSync(join(env.stateRoot, "deleted-since-plan")), false);
    await env.life.deleteMedia({ ...base_(env), ids: [env.rows.activeOnly.id] });
    assert.equal(existsSync(join(env.stateRoot, "deleted-since-plan")), false, "no open migration, no list");
    const store = createMigrationStateStore({ stateRoot: env.stateRoot });
    await store.create({
      id: "media-m2", state: "planned", space: "media", planDigest: `sha256:${"a".repeat(64)}`, source: { generation: "generation-media-a", versions: [] },
      target: { generation: "generation-media-c", fingerprintId: embeddingFingerprintId(fingerprintForProfile(NEW2)) },
    });
    const out = await env.life.deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.equal(out.ok, true);
    assert.deepEqual(readDeletedSincePlan({ baseDbPath: env.base, migrationId: "media-m2" }), [env.rows.both.id]);
    const path = join(env.stateRoot, "deleted-since-plan", "media-m2.json");
    if (process.platform !== "win32") assert.equal(lstatSync(path).mode & 0o777, 0o600);
    const again = await env.life.deleteMedia({ ...base_(env), ids: [env.rows.stranded.id] });
    assert.equal(again.ok, true);
    assert.deepEqual(readDeletedSincePlan({ baseDbPath: env.base, migrationId: "media-m2" }).sort(), [env.rows.both.id, env.rows.stranded.id].sort());
  });

  it("a failing write-ahead list refuses the delete: the row stays, nothing is removed", async () => {
    const env = await fixture();
    const store = createMigrationStateStore({ stateRoot: env.stateRoot });
    await store.create({
      id: "media-m3", state: "planned", space: "media", planDigest: `sha256:${"a".repeat(64)}`, source: { generation: "generation-media-a", versions: [] },
      target: { generation: "generation-media-c", fingerprintId: embeddingFingerprintId(fingerprintForProfile(NEW2)) },
    });
    mkdirSync(join(env.stateRoot, "deleted-since-plan", "media-m3.json"), { recursive: true }); // a directory where the file belongs
    const out = await env.life.deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.equal(out.ok, false);
    assert.equal(out.results[0].state, "error");
    assert.equal(out.results[0].reason, "write_ahead_failed");
    assert.ok(await inView(env, "active", env.rows.both.id));
    assert.ok(await inView(env, "previous", env.rows.both.id));
  });

  const openMigration = (env, id) => createMigrationStateStore({ stateRoot: env.stateRoot }).create({
    id, state: "planned", space: "media", planDigest: `sha256:${"a".repeat(64)}`, source: { generation: "generation-media-a", versions: [] },
    target: { generation: "generation-media-c", fingerprintId: embeddingFingerprintId(fingerprintForProfile(NEW2)) },
  });
  /** The space of `env` with patched views. */
  const patched = (env, patch) => Object.create(env.active, { store: { value: { ...env.active.store, views: (options) => env.active.store.views(options).map((view) => ({ ...view, ...patch(view) })) } } });
  const lifeOf = (env, patch) => createMediaLifecycle({ getSpace: async () => patched(env, patch), baseDbPath: env.base, lockWaitMs: 0 });
  const refuseWrites = { withWriteDb: async () => { throw new Error("maintenance"); } };
  const notesOf = (env) => readRemovals(env.base, AGENT).removals.map((note) => note.memoryId);

  it("N56-C-2: a delete that removed nothing takes its ids off the write-ahead list, and only its own", async () => {
    const env = await fixture();
    await openMigration(env, "media-m4");
    assert.equal((await env.life.deleteMedia({ ...base_(env), ids: [env.rows.activeOnly.id] })).ok, true);
    recordDeletedSincePlan({ baseDbPath: env.base, ids: [], left: ["left-row-0001"] });
    const out = await lifeOf(env, () => refuseWrites).deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.deepEqual([out.results[0].reason, out.results[0].changed], ["rewrite_failed", false]);
    assert.deepEqual(readRemovedSincePlan({ baseDbPath: env.base, migrationId: "media-m4" }), { ids: [env.rows.activeOnly.id], left: ["left-row-0001"] });
    assert.deepEqual(notesOf(env), [env.rows.activeOnly.id]);
    assert.equal((await env.life.deleteMedia({ ...base_(env), ids: [env.rows.both.id] })).ok, true);
    assert.ok(readDeletedSincePlan({ baseDbPath: env.base, migrationId: "media-m4" }).includes(env.rows.both.id));
  });

  it("N56-C-2: a write-ahead that fails half way takes the ids back too", async () => {
    const env = await fixture();
    await openMigration(env, "media-m5");
    writeFileSync(join(env.root, "_tombstones"), "not a directory");
    const out = await env.life.deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.equal(out.results[0].reason, "write_ahead_failed");
    assert.ok(await inView(env, "active", env.rows.both.id));
    assert.deepEqual(readDeletedSincePlan({ baseDbPath: env.base, migrationId: "media-m5" }), []);
  });

  it("N56-C-2: an id whose removal is still open stays listed and noted when a repeated delete fails; the retry then finishes it", async () => {
    const env = await fixture();
    await openMigration(env, "media-m6");
    const half = await lifeOf(env, (view) => (view.role === "previous" ? refuseWrites : {})).deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.deepEqual([half.results[0].reason, half.results[0].changed], ["rewrite_failed", true]);
    const again = await lifeOf(env, () => refuseWrites).deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.deepEqual([again.results[0].reason, again.results[0].changed], ["rewrite_failed", false]);
    assert.deepEqual(readDeletedSincePlan({ baseDbPath: env.base, migrationId: "media-m6" }), [env.rows.both.id]);
    assert.deepEqual(notesOf(env), [env.rows.both.id]);
    const done = await env.life.retryIncomplete(base_(env));
    assert.deepEqual([done.ok, done.completed], [true, [env.rows.both.id]]);
    assert.equal(await inView(env, "previous", env.rows.both.id), null);
    assert.deepEqual(notesOf(env), [env.rows.both.id]);
  });

  it("N56-C-5: a read pool that reports an old error while closing does not turn a finished delete into an unchanged one", async () => {
    const env = await fixture();
    const life = lifeOf(env, (view) => ({ reopenReaders: async () => { await view.reopenReaders(); throw new Error("late read failure"); } }));
    const out = await life.deleteMedia({ ...base_(env), ids: [env.rows.both.id] });
    assert.deepEqual([out.ok, out.results[0].state, out.results[0].blob], [true, "deleted", "removed"], JSON.stringify(out));
    assert.equal(isMediaRowDeleted(env.base, AGENT, env.rows.both.id), true);
    assert.deepEqual(notesOf(env), [env.rows.both.id]);
  });

  it("findSnapshotsHoldingMedia lists a snapshot that holds a real generation table (layout from createQuarantinedGeneration)", async () => {
    const env = await fixture();
    const stateDir = join(env.root, "state");
    mkdirSync(stateDir, { recursive: true });
    await env.active.shutdown();
    const snap = await createSnapshot({ stateDir, baseDbPath: env.base });
    const holders = await findSnapshotsHoldingMedia({ stateDir, agentId: AGENT, blobPaths: [env.rows.both.blobPath] });
    assert.equal(holders.length, 1);
    assert.equal(holders[0].id, snap.id);
    assert.deepEqual(holders[0].holds, ["blob", "table"]);
    const generationOnly = await createSnapshot({ stateDir, baseDbPath: env.base, excludeStoreNames: ["_media"], label: "gen-only" });
    const only = (await findSnapshotsHoldingMedia({ stateDir, agentId: AGENT })).find((h) => h.id === generationOnly.id);
    assert.deepEqual(only?.holds, ["table"], "the generation tables alone are found without the legacy store");
  });

  it("removeLegacyTables is refused while this process still reads the legacy tables (the register moved, no restart yet)", async () => {
    const env = await fixture({ pinLegacyFirst: true });
    const { readRegister } = await import("../lib/media/generation-register.js");
    const current = readRegister({ baseDbPath: env.base });
    writeRegister({ baseDbPath: env.base, expectedEpoch: current.epoch, active: entryOf(NEW, "generation-media-a"), retained: [{ ...retainedOf(OLD, LEGACY_MEDIA_GENERATION, "previous"), discarding: true }] });
    assert.equal(env.pre.store.tablesRoot(AGENT), join(env.base, "_media"), "the early space still has the legacy room pinned");
    const life = createMediaLifecycle({ getSpace: async () => env.pre, baseDbPath: env.base, lockWaitMs: 0 });
    const out = await life.removeLegacyTables({ agentId: AGENT, workspaceDir: env.workspaceDir });
    assert.deepEqual([out.ok, out.code], [false, "restart_required"]);
    assert.ok(existsSync(join(env.base, "_media", AGENT, "memories.lance")));
  });

  it("removeLegacyTables removes only memories.lance and _embedding_identity.lance, never blobs or foreign files; refused while the legacy room is kept", async () => {
    const env = await fixture();
    const agentDir = join(env.base, "_media", AGENT);
    writeFileSync(join(agentDir, "foreign.txt"), "keep me");
    const refused = await env.life.removeLegacyTables({ agentId: AGENT, workspaceDir: env.workspaceDir });
    assert.deepEqual([refused.ok, refused.code], [false, "legacy_in_use"], "retained and not discarding");
    // Mark the legacy entry as discarding (the register then leaves it out of the views).
    const { readRegister } = await import("../lib/media/generation-register.js");
    const current = readRegister({ baseDbPath: env.base });
    writeRegister({ baseDbPath: env.base, expectedEpoch: current.epoch, active: entryOf(NEW, "generation-media-a"), retained: [{ ...retainedOf(OLD, LEGACY_MEDIA_GENERATION, "previous"), discarding: true }] });
    const { readRegister: rr } = await import("../lib/media/generation-register.js");
    assert.equal(rr({ baseDbPath: env.base }).retained[0].discarding, true);
    const out = await env.life.removeLegacyTables({ agentId: AGENT, workspaceDir: env.workspaceDir, reason: "test" });
    assert.deepEqual([out.ok, out.removed.sort()], [true, ["_embedding_identity.lance", "memories.lance"]]);
    assert.equal(existsSync(join(agentDir, "memories.lance")), false);
    assert.equal(existsSync(join(agentDir, "_embedding_identity.lance")), false);
    assert.ok(existsSync(join(agentDir, "foreign.txt")));
    assert.ok(existsSync(join(agentDir, "blobs")), "blobs stay");
    assert.ok(audits(env).some((e) => e.event === "media.legacy.removed"));
    assert.ok(await env.active.store.getRow(AGENT, env.rows.activeOnly.id), "the active generation is untouched");
  });

  describe("removeLegacyTables refusals (13a-10)", () => {
    async function discarded(lifeOptions = {}) {
      const env = await fixture();
      const { readRegister } = await import("../lib/media/generation-register.js");
      const current = readRegister({ baseDbPath: env.base });
      writeRegister({ baseDbPath: env.base, expectedEpoch: current.epoch, active: entryOf(NEW, "generation-media-a"), retained: [{ ...retainedOf(OLD, LEGACY_MEDIA_GENERATION, "previous"), discarding: true }] });
      const life = createMediaLifecycle({ getSpace: async () => env.active, baseDbPath: env.base, lockWaitMs: 0, ...lifeOptions });
      return { env, life, memories: join(env.base, "_media", AGENT, "memories.lance") };
    }

    it("a failing audit refuses the removal: nothing is deleted without its log entry", async () => {
      const { env, life, memories } = await discarded();
      writeFileSync(join(env.workspaceDir, ".adaptive-learning"), "in the way");
      const out = await life.removeLegacyTables({ agentId: AGENT, workspaceDir: env.workspaceDir });
      assert.deepEqual([out.ok, out.code, out.removed], [false, "storage", []]);
      assert.ok(existsSync(memories));
    });

    it("a busy optimizer lock refuses the removal and writes no audit entry", async () => {
      const { env, life, memories } = await discarded({ acquireLock: () => ({ acquired: false, path: "x", holder: null }) });
      const out = await life.removeLegacyTables({ agentId: AGENT, workspaceDir: env.workspaceDir });
      assert.deepEqual([out.ok, out.code], [false, "busy"]);
      assert.ok(existsSync(memories));
      assert.equal(audits(env).length, 0);
    });

    it("without tables on disk it succeeds with an empty list and audits nothing", async () => {
      const { env, life } = await discarded();
      assert.equal((await life.removeLegacyTables({ agentId: AGENT, workspaceDir: env.workspaceDir })).ok, true);
      const again = await life.removeLegacyTables({ agentId: AGENT, workspaceDir: env.workspaceDir });
      assert.deepEqual([again.ok, again.removed], [true, []]);
      assert.equal(audits(env).filter((e) => e.event === "media.legacy.removed").length, 1);
    });
  });
});

describe("deleted-since-plan list (13a-14)", () => {
  it("only the open migration states get a list; finished ones never do, and an invalid row id is refused", async () => {
    const { OPEN_MIGRATION_STATES, recordDeletedSincePlan } = await import("../lib/media/deleted-since-plan.js");
    assert.deepEqual([...OPEN_MIGRATION_STATES], ["planned", "confirmed", "running", "validating", "ready_to_switch", "switching", "rollback_planned", "rolling_back"]);
    for (const finished of ["completed", "failed", "cancelled", "rolled_back"]) assert.equal(OPEN_MIGRATION_STATES.includes(finished), false, finished);
    const root = makeTempDir("media-dsp-");
    assert.throws(() => recordDeletedSincePlan({ baseDbPath: root, ids: ["../escape"] }), TypeError);
    assert.deepEqual(recordDeletedSincePlan({ baseDbPath: root, ids: [] }), { migrations: 0 });
  });
});
