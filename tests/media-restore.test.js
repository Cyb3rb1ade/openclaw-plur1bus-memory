/** Media that were deleted after a snapshot stay deleted when it is restored (N55-A-26). */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { AGENT, buildEnv, JPEG, sha } from "./helpers/media-switch-env.js";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { mediaRowId } from "../engine/store/media-db.js";
import { createMediaLifecycle, mediaArchiveDir, scanFilesForNeedles } from "../lib/media/delete.js";
import { isMediaJobDeleted, isMediaRowDeleted, mediaJobId } from "../lib/media/queue.js";
import { createSnapshot, MEDIA_SNAPSHOT_NAMES } from "../lib/snapshot/store-snapshot.js";
import { readRemovals, recordRemoval } from "../lib/tombstone.js";

const script = name => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
const TEXT = "GEHEIMER-MARKERTEXT-4711";
const described = { text: TEXT, derivedTextSource: "image-description" };
const msgId = n => `msg-${sha(n)}`;
const rowId = n => mediaRowId({ sourceMessageId: msgId(n), index: 0, mediaSha256: sha(n) });
const put = (env, n, extra = {}, bytes = JPEG(n)) => env.put(n, bytes, "jpg", { sourceMessageId: msgId(n), ...extra });
const target = env => ({ agentId: AGENT, archiveDir: env.archive, workspaceDir: env.workspace });
const snapshot = (env, options = {}) => createSnapshot({ stateDir: env.root, baseDbPath: env.base, ...options });
const notes = env => readRemovals(env.base, AGENT).removals.map(note => note.memoryId).sort();
const run = (name, args, env) => spawnSyncBounded(process.execPath, [script(name), ...args], { encoding: "utf8", env: { ...process.env, OPENCLAW_HOME: env.root } });
const restore = (env, id) => run("snapshot-store.mjs", ["restore", "--state-dir", env.root, "--base-db-path", env.base, "--id", id, "--json"], env);
const blobFile = (env, row) => join(env.base, "_media", AGENT, row.blobPath);

function filesBelow(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
}

/** The row stands in no view, its text in no media file, and neither intake nor worker takes the medium again. */
async function assertGone(env, n) {
  const id = rowId(n);
  for (const view of env.space.store.views({ includeTargets: true, includeLegacy: true })) {
    assert.equal(await view.getRow(AGENT, id), null, `row ${n} in ${view.generation}`);
  }
  assert.equal(isMediaRowDeleted(env.base, AGENT, id), true);
  assert.equal(isMediaJobDeleted(env.base, AGENT, mediaJobId(AGENT, msgId(n), 0)), true);
}

function assertNoText(env) {
  const dirs = ["_media", "_media-reembedding"].map(name => join(env.base, name)).filter(dir => existsSync(dir));
  assert.deepEqual([...scanFilesForNeedles(dirs.flatMap(filesBelow), [{ key: "text", bytes: Buffer.from(TEXT) }])], []);
  assert.deepEqual(readdirSync(env.base).filter(name => name.startsWith(".media-reapply-")), []);
}

describe("deleted media after a restore", () => {
  const envs = [];
  after(async () => { for (const env of envs) await env.cleanup(); });
  const make = async () => { const env = await buildEnv(); envs.push(env); return env; };

  /** A room after the first switch: row 1 stands in the live generation and in the legacy room. */
  async function switched() {
    const env = await make();
    env.one = await put(env, 1, described);
    env.two = await put(env, 2);
    const planned = await env.ready();
    const out = await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.equal(out.ok, true, JSON.stringify(out));
    await env.restart();
    env.live = env.space.store.views().find(view => view.role === "active").generation;
    return env;
  }

  it("covers media delete, linked forgetting and retention, and keeps a shared blob", async () => {
    const env = await make();
    const direct = await put(env, 1, described);
    const linked = await put(env, 2);
    const kept = await put(env, 3, {}, JPEG(2));
    const expired = await put(env, 4, { expiresAt: 1 });
    assert.equal(linked.blobPath, kept.blobPath);
    const snap = await snapshot(env);
    for (const out of [
      await env.life.deleteMedia({ ...target(env), ids: [direct.id] }),
      await env.life.deleteBySourceMessage({ ...target(env), sourceMessageId: msgId(2) }),
      await env.life.purgeExpired(target(env)),
    ]) assert.equal(out.ok, true, JSON.stringify(out));
    assert.deepEqual(notes(env), [direct.id, linked.id, expired.id].sort());
    assert.equal(readFileSync(join(env.root, "_tombstones", `${AGENT}.removals.log`), "utf8").includes(TEXT), false);

    await env.space.shutdown();
    const result = restore(env, snap.id);
    assert.equal(result.status, 0, result.stderr);
    await env.restart();
    await assertGone(env, 1);
    await assertGone(env, 2);
    await assertGone(env, 4);
    assertNoText(env);
    assert.ok(await env.row(kept.id));
    assert.deepEqual([direct, kept, expired].map(row => existsSync(blobFile(env, row))), [false, true, false]);
  });

  it("reaches every generation, also through reapply-tombstones --apply", async () => {
    const env = await switched();
    const snap = await snapshot(env);
    const older = join(env.root, "older");
    cpSync(env.base, older, { recursive: true });
    assert.equal((await env.life.deleteMedia({ ...target(env), ids: [env.one.id] })).ok, true);
    await env.space.shutdown();

    const result = restore(env, snap.id);
    assert.equal(result.status, 0, result.stderr);
    await env.restart();
    await assertGone(env, 1);
    assertNoText(env);

    await env.space.shutdown();
    rmSync(env.base, { recursive: true });
    cpSync(older, env.base, { recursive: true });
    const args = ["--base-db-path", env.base];
    const dry = run("reapply-tombstones.mjs", args, env);
    assert.deepEqual(JSON.parse(dry.stdout).applied, [{ agent: AGENT, memoryId: env.one.id, dryRun: true }]);
    assert.ok(existsSync(blobFile(env, env.one)), "a dry run changes nothing");
    const applied = run("reapply-tombstones.mjs", [...args, "--apply"], env);
    assert.equal(applied.status, 0, applied.stdout + applied.stderr);
    assert.deepEqual(JSON.parse(applied.stdout).applied, [{ agent: AGENT, memoryId: env.one.id }]);
    await env.restart();
    await assertGone(env, 1);
    assertNoText(env);
    assert.equal(existsSync(blobFile(env, env.one)), false);
    assert.ok(await env.row(env.two.id));
    assert.ok(existsSync(blobFile(env, env.two)));
  });

  for (const named of [false, true]) for (const aliased of ["config", "argument"]) {
    it(`N56-A-2 removes the row when a link names the store, named=${named}, link in the ${aliased}`, { skip: process.platform === "win32" && "creating a symlink needs extra rights on win32" }, async () => {
      const env = await make();
      const row = await put(env, 1, described);
      // The registry lies next to the configured spelling of the path.
      const alias = join(env.root, "alias");
      symlinkSync(env.root, alias);
      const linked = join(alias, relative(env.root, env.base));
      const [configured, given] = aliased === "config" ? [linked, env.base] : [env.base, linked];
      writeFileSync(join(env.root, "openclaw.json"), JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config: {
        baseDbPath: configured, ...(named ? { namespaces: { activeWriteNamespace: "primary" } } : {}),
      } } } } }));
      const snap = await snapshot(env, { baseDbPath: given });
      assert.equal((await env.life.deleteMedia({ ...target(env), ids: [row.id] })).ok, true);
      await env.space.shutdown();
      const result = run("snapshot-store.mjs", ["restore", "--state-dir", env.root, "--base-db-path", given, "--id", snap.id, "--json"], env);
      assert.equal(result.status, 0, result.stderr);
      await env.restart();
      await assertGone(env, 1);
      assertNoText(env);
      assert.equal(existsSync(blobFile(env, row)), false);
    });
  }

  it("refuses the delete when the note cannot be written, and withdraws the note of a row that was not removed", async () => {
    const env = await make();
    const row = await put(env, 1);
    const pending = () => readdirSync(mediaArchiveDir(env.archive, AGENT)).filter(name => name.startsWith("pending-verify-"));
    writeFileSync(join(env.root, "_tombstones"), "not a directory");
    const refused = await env.life.deleteMedia({ ...target(env), ids: [row.id] });
    assert.equal(refused.results[0].reason, "write_ahead_failed");
    assert.ok(await env.row(row.id));
    assert.deepEqual(pending(), []);
    rmSync(join(env.root, "_tombstones"));

    // The pending record comes after the note: its failure takes the note back.
    const log = join(env.root, "_tombstones", `${AGENT}.removals.log`);
    const now = () => { if (existsSync(log)) throw new Error("disk full"); return Date.now(); };
    const half = await createMediaLifecycle({ getSpace: async () => env.space, baseDbPath: env.base, now }).deleteMedia({ ...target(env), ids: [row.id] });
    assert.equal(half.results[0].reason, "write_ahead_failed");
    assert.ok(readRemovals(env.base, AGENT).seen.has(row.id));
    assert.deepEqual(notes(env), []);
    rmSync(log);

    await env.gate.enter({ reason: "test", migrationId: "media-m1" });
    const failed = await env.life.deleteMedia({ ...target(env), ids: [row.id] });
    assert.equal(failed.results[0].reason, "rewrite_failed", JSON.stringify(failed));
    assert.ok(readRemovals(env.base, AGENT).seen.has(row.id));
    assert.deepEqual(notes(env), []);
  });

  it("notes a row only when no spared generation holds it", async () => {
    const env = await switched();
    const stranded = await put(env, 3);
    const legacy = env.space.store.views().find(view => view.role !== "active");
    const out = await env.life.deleteMedia({ ...target(env), ids: [env.one.id], exceptGenerations: [env.live] });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(await legacy.getRow(AGENT, env.one.id), null);
    assert.ok(await env.row(env.one.id));
    assert.deepEqual(notes(env), []);
    assert.equal((await env.life.deleteMedia({ ...target(env), ids: [stranded.id], exceptGenerations: [legacy.generation] })).ok, true);
    assert.deepEqual(notes(env), [stranded.id]);
  });

  it("leaves a carried-over media space alone", async () => {
    const env = await make();
    const row = await put(env, 1);
    const kept = await put(env, 2);
    const snap = await snapshot(env, { excludeStoreNames: [...MEDIA_SNAPSHOT_NAMES] });
    assert.equal((await env.life.deleteMedia({ ...target(env), ids: [row.id] })).ok, true);
    await env.space.shutdown();
    const result = restore(env, snap.id);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).result.carriedOver.sort(), [".media-queue", "_media"]);
    await env.restart();
    await assertGone(env, 1);
    assert.ok(await env.row(kept.id));
  });

  it("sets only the markers in a snapshot from before the media space", async () => {
    const root = makeTempDir("media-restore-early-");
    const env = { root, base: join(root, "base") };
    mkdirSync(env.base);
    writeFileSync(join(env.base, "registry.json"), "{}\n");
    const snap = await snapshot(env);
    recordRemoval(env.base, AGENT, { memoryId: rowId(1), source: "media.delete", media: { sourceMessageId: msgId(1), mediaSha256: sha(1), blobPaths: [] } });
    const result = restore(env, snap.id);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(isMediaRowDeleted(env.base, AGENT, rowId(1)), true);
    assert.equal(isMediaJobDeleted(env.base, AGENT, mediaJobId(AGENT, msgId(1), 0)), true);
    assert.deepEqual(readdirSync(env.base).filter(name => name.startsWith("_media")), []);
  });
});
