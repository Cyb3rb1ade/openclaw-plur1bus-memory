import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BLOB_EXTENSIONS, createBlobStore, normalizeBlobExtension, sha256Hex } from "../lib/media/blob-store.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const posix = process.platform !== "win32";
const LIMITS = { maxBlobBytes: 64, maxStoreBytes: 150 };
const make = (extra = {}) => {
  const base = makeTempDir("media-blob-");
  const store = createBlobStore({ baseDbPath: base, agentId: "bernd", limits: LIMITS, ...extra });
  return { base, store, root: join(base, "_media", "bernd") };
};
const bytesOf = (text) => Buffer.from(text);

describe("blob store", () => {
  it("names a copy after the sha256 of its bytes and stores it with private modes", () => {
    const { store, root } = make();
    const bytes = bytesOf("ogg opus bytes");
    const result = store.put({ bytes, ext: "OGG" });
    const sha = sha256Hex(bytes);
    assert.deepEqual(result, { state: "ok", blobSha256: sha, blobPath: `blobs/${sha.slice(0, 2)}/${sha}.ogg`, blobBytes: bytes.length });
    const file = join(root, result.blobPath);
    assert.deepEqual(readFileSync(file), bytes);
    if (posix) {
      assert.equal(statSync(file).mode & 0o777, 0o600);
      for (const dir of [join(root, "blobs"), join(root, "blobs", sha.slice(0, 2)), root, join(root, "..")]) assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
    }
    assert.deepEqual(store.read(result.blobPath), bytes);
  });

  it("is idempotent, leaves no temporary file behind and counts the bytes once", () => {
    const { store, root } = make();
    const bytes = bytesOf("same content");
    const first = store.put({ bytes, ext: "mp3" });
    const second = store.put({ bytes, ext: "mp3" });
    assert.deepEqual(second, first);
    assert.equal(store.usageBytes(), bytes.length);
    const shard = join(root, "blobs", first.blobSha256.slice(0, 2));
    assert.deepEqual(readdirSync(shard), [`${first.blobSha256}.mp3`]);
  });

  it("refuses to write while a limit is unset, and nothing is created", () => {
    for (const limits of [{ maxBlobBytes: null, maxStoreBytes: 100 }, { maxBlobBytes: 10, maxStoreBytes: null }, undefined]) {
      const { base, store } = make({ limits });
      assert.throws(() => store.put({ bytes: bytesOf("x"), ext: "jpg" }), (error) => error.code === "media_limits_missing");
      assert.equal(existsSync(join(base, "_media")), false);
    }
  });

  it("returns too_large without writing for a blob over maxBlobBytes and for a store that would pass maxStoreBytes", () => {
    const { base, store, root } = make();
    const big = store.put({ bytes: Buffer.alloc(65, 1), ext: "wav" });
    assert.equal(big.state, "too_large");
    assert.equal(big.reason, "blob_limit");
    assert.equal(big.blobPath, "");
    assert.match(big.blobSha256, /^[0-9a-f]{64}$/);
    assert.equal(existsSync(join(base, "_media")), false, "nothing was created for an oversize blob");
    for (let i = 0; i < 2; i += 1) assert.equal(store.put({ bytes: Buffer.alloc(60, i + 2), ext: "wav" }).state, "ok");
    const full = store.put({ bytes: Buffer.alloc(60, 9), ext: "wav" });
    assert.equal(full.state, "too_large");
    assert.equal(full.reason, "store_limit");
    assert.equal(store.usageBytes(), 120);
    assert.ok(existsSync(root));
  });

  it("accepts only allowlisted extensions", () => {
    const { store } = make();
    for (const ext of ["exe", "svg", "../x", "", undefined, "jpg/../../x"]) assert.throws(() => store.put({ bytes: bytesOf("x"), ext }), (error) => error.code === "media_blob_ext", String(ext));
    assert.equal(normalizeBlobExtension(".JPEG"), "jpg");
    assert.equal(normalizeBlobExtension("opus"), "ogg");
    assert.ok(BLOB_EXTENSIONS.every((ext) => normalizeBlobExtension(ext) === ext));
  });

  it("refuses a closed gate before any byte or directory is written, for put and remove", () => {
    const { base, store } = make({ writeGate: () => { throw Object.assign(new Error("closed"), { code: "migration_switching" }); } });
    assert.throws(() => store.put({ bytes: bytesOf("x"), ext: "jpg" }), (error) => error.code === "migration_switching");
    assert.throws(() => store.remove(`blobs/aa/${"a".repeat(64)}.jpg`), (error) => error.code === "migration_switching");
    assert.equal(existsSync(join(base, "_media")), false);
  });

  it("read verifies the hash, rejects foreign paths and reads a missing store as null", () => {
    const { base, store, root } = make();
    assert.equal(store.read(`blobs/aa/${"a".repeat(64)}.jpg`), null, "missing store");
    assert.equal(existsSync(join(base, "_media")), false, "a read creates nothing");
    const put = store.put({ bytes: bytesOf("original"), ext: "png" });
    for (const bad of ["../../etc/passwd", `blobs/zz/${"a".repeat(64)}.png`, `blobs/ab/${put.blobSha256}.png`, "/etc/passwd", `blobs/${put.blobSha256.slice(0, 2)}/${put.blobSha256}.exe`, null]) {
      assert.throws(() => store.read(bad), (error) => error.code === "media_blob_path", String(bad));
    }
    writeFileSync(join(root, put.blobPath), "tampered");
    assert.throws(() => store.read(put.blobPath), (error) => error.code === "media_blob_hash");
    assert.equal(store.read(`blobs/${put.blobSha256.slice(0, 2)}/${put.blobSha256.slice(0, 2)}${"0".repeat(62)}.png`), null, "a well-formed path without a file is missing, not an error");
  });

  it("a damaged file under the same name is replaced by a put of the real content", () => {
    const { store, root } = make();
    const put = store.put({ bytes: bytesOf("real"), ext: "flac" });
    writeFileSync(join(root, put.blobPath), "broken");
    store.put({ bytes: bytesOf("real"), ext: "flac" });
    assert.deepEqual(store.read(put.blobPath), bytesOf("real"));
    assert.equal(store.usageBytes(), 4);
  });

  it("remove deletes the copy, tolerates a missing one and updates the count", () => {
    const { store } = make();
    const put = store.put({ bytes: bytesOf("to delete"), ext: "jpg" });
    assert.equal(store.remove(put.blobPath), true);
    assert.equal(store.remove(put.blobPath), false);
    assert.equal(store.read(put.blobPath), null);
    assert.equal(store.usageBytes(), 0);
  });

  it("refuses a symlink anywhere below _media", { skip: !posix }, () => {
    const { base, store, root } = make();
    store.put({ bytes: bytesOf("first"), ext: "jpg" });
    const outside = makeTempDir("media-blob-outside-");
    const sha = sha256Hex(bytesOf("second"));
    // shard directory replaced by a link to a directory outside the store
    mkdirSync(join(outside, "target"));
    symlinkSync(join(outside, "target"), join(root, "blobs", sha.slice(0, 2)));
    assert.throws(() => store.put({ bytes: bytesOf("second"), ext: "jpg" }), (error) => error.code === "media_blob_symlink");
    assert.deepEqual(readdirSync(join(outside, "target")), []);
    assert.throws(() => store.read(`blobs/${sha.slice(0, 2)}/${sha}.jpg`), (error) => error.code === "media_blob_symlink");
    // the agent directory itself replaced by a link
    const other = make();
    other.store.put({ bytes: bytesOf("x"), ext: "jpg" });
    const stash = makeTempDir("media-blob-stash-");
    const fresh = createBlobStore({ baseDbPath: stash, agentId: "bernd", limits: LIMITS });
    mkdirSync(join(stash, "_media"));
    symlinkSync(join(other.base, "_media", "bernd"), join(stash, "_media", "bernd"));
    assert.throws(() => fresh.put({ bytes: bytesOf("y"), ext: "jpg" }), (error) => error.code === "media_blob_symlink");
    assert.ok(lstatSync(join(stash, "_media", "bernd")).isSymbolicLink());
    // a blob file replaced by a link
    const linked = make();
    const put = linked.store.put({ bytes: bytesOf("linked"), ext: "jpg" });
    const target = join(outside, "payload");
    writeFileSync(target, "linked");
    const file = join(linked.root, put.blobPath);
    rmSync(file);
    symlinkSync(target, file);
    assert.throws(() => linked.store.read(put.blobPath), (error) => error.code === "media_blob_symlink");
    assert.ok(base);
  });

  it("agent ids that are not safe are refused", () => {
    assert.throws(() => createBlobStore({ baseDbPath: makeTempDir("media-blob-id-"), agentId: "../x", limits: LIMITS }));
  });
});
