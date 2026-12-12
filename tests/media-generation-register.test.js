/**
 * Room register of the media space (design media-switch-design.md section 1): T-R1 to T-R12.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MEDIA_VECTOR_DIM, mediaEmbeddingIdentity } from "../engine/store/media-db.js";
import { fingerprintForProfile, normalizeProfile } from "../lib/local-inference/profiles.js";
import { embeddingFingerprintId } from "../lib/reembedding/fingerprint.js";
import { identityId } from "../lib/providers/embedding-identity.js";
import { mediaIdentityFromFingerprint } from "../lib/media/reembed.js";
import {
  LEGACY_MEDIA_GENERATION, hasUnresolvedMigration, mediaRegisterPaths, readRegister, resolveBlobRoot, resolveMediaRoots, withMediaRoomLock, writeRegister,
} from "../lib/media/generation-register.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { resolveActiveMediaProfile } from "../lib/media/active-profile.js";
import { pickMediaProfile } from "../adapter/openclaw/register-media-worker.js";
import { resolveProfile } from "../lib/local-inference/profiles.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const profile = (id, sha) => normalizeProfile({
  id, model: `gemma-${id}`, backend: "llama-server", dimensions: MEDIA_VECTOR_DIM, artifactSha256: sha.repeat(64), media: { modalities: ["image", "audio"] },
});
const identityOf = (p) => mediaIdentityFromFingerprint(fingerprintForProfile(p));
const OLD = profile("media-old", "a");
const NEW = profile("media-new", "b");

function entryOf(p, generation, extra = {}) {
  const fingerprint = fingerprintForProfile(p);
  return {
    generation, fingerprintId: embeddingFingerprintId(fingerprint), fingerprint: JSON.parse(JSON.stringify(fingerprint)),
    identityId: identityId(mediaIdentityFromFingerprint(fingerprint)), dimensions: MEDIA_VECTOR_DIM, migrationId: "media-m1", since: 1, ...extra,
  };
}
const retainedOf = (p, generation, role, extra = {}) => {
  const { generation: g, fingerprintId, fingerprint, identityId: id } = entryOf(p, generation);
  return { generation: g, role, fingerprintId, fingerprint, identityId: id, migrationId: "media-m1", strandedRows: 0, discardPending: false, discarding: false, ...extra };
};

/** Manifest of a media generation directory as `createQuarantinedGeneration` writes it (no tables needed here). */
function makeGeneration(base, generation, p, overrides = {}) {
  const dir = join(mediaRegisterPaths(base).stateRoot, "generations", generation);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "generation.json"), JSON.stringify({
    schemaVersion: 1, generation, space: "media", fingerprintId: embeddingFingerprintId(fingerprintForProfile(p)), dimensions: MEDIA_VECTOR_DIM, tables: {}, ...overrides,
  }));
  return dir;
}
const base = () => { const dir = makeTempDir("media-register-"); mkdirSync(join(dir, "base")); return join(dir, "base"); };
const tree = (root) => (existsSync(root) ? readdirSync(root, { recursive: true }).sort() : []);
const posix = process.platform !== "win32";

describe("media room register", () => {
  it("T-R1 a missing file is the legacy room and reading creates nothing", () => {
    const dir = base();
    const before = tree(dir);
    const register = readRegister({ baseDbPath: dir });
    assert.deepEqual([register.present, register.epoch, register.active.generation, register.retained.length], [false, 0, LEGACY_MEDIA_GENERATION, 0]);
    const roots = resolveMediaRoots({ baseDbPath: dir });
    assert.equal(roots.legacy, true);
    assert.equal(roots.active.tablesRoot(), join(dir, "_media"));
    assert.equal(roots.active.identity(), null, "without a register the identity comes from the configuration");
    assert.deepEqual(tree(dir), before);
  });

  it("T-R2 roundtrip, mode 0600 and a rising epoch", () => {
    const dir = base();
    makeGeneration(dir, "generation-media-a", NEW);
    const first = writeRegister({ baseDbPath: dir, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a"), retained: [retainedOf(OLD, LEGACY_MEDIA_GENERATION, "previous", { strandedRows: 3 })] });
    assert.equal(first.epoch, 1);
    const read = readRegister({ baseDbPath: dir });
    assert.deepEqual([read.present, read.epoch, read.active.generation, read.retained[0].strandedRows], [true, 1, "generation-media-a", 3]);
    if (posix) assert.equal(lstatSync(mediaRegisterPaths(dir).registerPath).mode & 0o777, 0o600);
    assert.equal(writeRegister({ baseDbPath: dir, expectedEpoch: 1, active: first.active, retained: first.retained }).epoch, 2);
    assert.ok(!readdirSync(mediaRegisterPaths(dir).controlDir).some((name) => name.endsWith(".tmp")), "no temp file stays");
  });

  it("T-R3 an abort between the temp file and the rename leaves the old file, a leftover temp file is replaced", () => {
    const dir = base();
    makeGeneration(dir, "generation-media-a", NEW);
    writeRegister({ baseDbPath: dir, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") });
    const bytes = readFileSync(mediaRegisterPaths(dir).registerPath, "utf8");
    assert.throws(() => writeRegister({
      baseDbPath: dir, expectedEpoch: 1, active: entryOf(OLD, LEGACY_MEDIA_GENERATION), hook: () => { throw new Error("crash"); },
    }), /crash/);
    assert.equal(readFileSync(mediaRegisterPaths(dir).registerPath, "utf8"), bytes);
    assert.equal(readRegister({ baseDbPath: dir }).active.generation, "generation-media-a");
    writeFileSync(`${mediaRegisterPaths(dir).registerPath}.${process.pid}.tmp`, "stale");
    assert.equal(writeRegister({ baseDbPath: dir, expectedEpoch: 1, active: entryOf(OLD, LEGACY_MEDIA_GENERATION) }).epoch, 2);
  });

  it("T-R4 broken JSON is media_register_invalid for read and roots, never the legacy room", () => {
    const dir = base();
    mkdirSync(mediaRegisterPaths(dir).controlDir, { recursive: true });
    writeFileSync(mediaRegisterPaths(dir).registerPath, "{broken");
    for (const call of [() => readRegister({ baseDbPath: dir }), () => resolveMediaRoots({ baseDbPath: dir })]) {
      assert.throws(call, (error) => error.code === "media_register_invalid");
    }
  });

  it("T-R5 a register naming a missing directory, a missing manifest, a wrong fingerprint or a wrong dimension is media_register_invalid", () => {
    const missingDir = base();
    writeRegister({ baseDbPath: missingDir, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") });
    assert.throws(() => resolveMediaRoots({ baseDbPath: missingDir }), (error) => error.code === "media_register_invalid");

    const noManifest = base();
    mkdirSync(join(mediaRegisterPaths(noManifest).stateRoot, "generations", "generation-media-a"), { recursive: true });
    writeRegister({ baseDbPath: noManifest, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") });
    assert.throws(() => resolveMediaRoots({ baseDbPath: noManifest }), (error) => error.code === "media_register_invalid");

    const wrongFingerprint = base();
    makeGeneration(wrongFingerprint, "generation-media-a", OLD);
    writeRegister({ baseDbPath: wrongFingerprint, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") });
    assert.throws(() => resolveMediaRoots({ baseDbPath: wrongFingerprint }), (error) => error.code === "media_register_invalid");

    const wrongDimension = base();
    makeGeneration(wrongDimension, "generation-media-a", NEW, { dimensions: 1024 });
    writeRegister({ baseDbPath: wrongDimension, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") });
    assert.throws(() => resolveMediaRoots({ baseDbPath: wrongDimension }), (error) => error.code === "media_register_invalid");

    const textSpace = base();
    makeGeneration(textSpace, "generation-media-a", NEW, { space: "text" });
    writeRegister({ baseDbPath: textSpace, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") });
    assert.throws(() => resolveMediaRoots({ baseDbPath: textSpace }), (error) => error.code === "media_register_invalid");
  });

  it("T-R6 an identityId that differs from the fingerprint is media_register_invalid", () => {
    const dir = base();
    makeGeneration(dir, "generation-media-a", NEW);
    writeRegister({ baseDbPath: dir, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") });
    const path = mediaRegisterPaths(dir).registerPath;
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.active.identityId = "0".repeat(64);
    writeFileSync(path, JSON.stringify(file));
    assert.throws(() => readRegister({ baseDbPath: dir }), (error) => error.code === "media_register_invalid");
    assert.throws(() => writeRegister({ baseDbPath: dir, expectedEpoch: 1, active: { ...entryOf(NEW, "generation-media-a"), identityId: "bad" } }), (error) => error.code === "media_register_invalid");
  });

  it("T-R7 retained keeps previous and holders, structurally validated; a gone retained directory does not brick the store", () => {
    const dir = base();
    makeGeneration(dir, "generation-media-b", NEW);
    const retained = [retainedOf(OLD, LEGACY_MEDIA_GENERATION, "previous", { strandedRows: 17 }), retainedOf(OLD, "generation-media-gone", "holder", { strandedRows: 2 })];
    writeRegister({ baseDbPath: dir, expectedEpoch: 0, active: entryOf(NEW, "generation-media-b"), retained });
    const roots = resolveMediaRoots({ baseDbPath: dir });
    assert.deepEqual(roots.retained.map((entry) => [entry.generation, entry.role, entry.strandedRows]), [[LEGACY_MEDIA_GENERATION, "previous", 17], ["generation-media-gone", "holder", 2]]);
    assert.equal(roots.retained[0].tablesRoot(), join(dir, "_media"));
    assert.throws(() => roots.retained[1].tablesRoot(), (error) => error.code === "media_register_invalid", "resolved lazily, only when asked for");
    assert.throws(() => writeRegister({
      baseDbPath: dir, expectedEpoch: 1, active: entryOf(NEW, "generation-media-b"),
      retained: [retainedOf(OLD, "generation-x", "previous"), retainedOf(OLD, "generation-y", "previous")],
    }), (error) => error.code === "media_register_invalid", "one previous at most");
  });

  it("T-R8 roots per agent: tables follow the register, blobs stay in _media/<agent>/blobs", () => {
    const dir = base();
    const generationDir = makeGeneration(dir, "generation-media-a", NEW);
    assert.equal(resolveBlobRoot(dir, "bernd"), join(dir, "_media", "bernd", "blobs"));
    assert.equal(resolveMediaRoots({ baseDbPath: dir }).active.tablesRoot(), join(dir, "_media"));
    writeRegister({ baseDbPath: dir, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") });
    const roots = resolveMediaRoots({ baseDbPath: dir });
    assert.equal(roots.legacy, false);
    assert.equal(roots.active.tablesRoot(), realpathSync(generationDir));
    assert.equal(resolveBlobRoot(dir, "bernd"), join(dir, "_media", "bernd", "blobs"), "the blob root never follows the register");
    assert.throws(() => resolveBlobRoot(dir, "../x"));
  });

  it("T-R9 the identity of the store bridge equals the identity of the register for the same profile", () => {
    const fingerprint = fingerprintForProfile(OLD);
    const fromRegister = mediaIdentityFromFingerprint(fingerprint);
    const fromBridge = mediaEmbeddingIdentity({
      provider: "local-inference", model: OLD.model, revision: OLD.revision ?? OLD.id, backend: OLD.backend,
      artifacts: [{ path: "model", sha256: OLD.artifactSha256 }], modalities: OLD.media.modalities, preprocessing: OLD.media.preprocessing,
      dtype: OLD.dtype, pooling: OLD.pooling, normalization: OLD.normalization,
    });
    assert.equal(identityId(fromRegister), identityId(fromBridge));
    const dir = base();
    makeGeneration(dir, "generation-media-a", OLD);
    writeRegister({ baseDbPath: dir, expectedEpoch: 0, active: entryOf(OLD, "generation-media-a") });
    assert.equal(identityId(resolveMediaRoots({ baseDbPath: dir }).active.identity()), identityId(fromBridge));
  });

  it("T-R11 expectedEpoch: a second writer gets media_register_conflict; a second lifecycle action under the mutex is refused", async () => {
    const dir = base();
    makeGeneration(dir, "generation-media-a", NEW);
    writeRegister({ baseDbPath: dir, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") });
    assert.throws(() => writeRegister({ baseDbPath: dir, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") }), (error) => error.code === "media_register_conflict");
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const first = withMediaRoomLock(dir, () => gate);
    await assert.rejects(() => withMediaRoomLock(dir, async () => "second"), (error) => error.code === "action_in_progress");
    release("done");
    assert.equal(await first, "done");
    assert.equal(await withMediaRoomLock(dir, async () => "after"), "after", "the lock is released");
    const other = base();
    const held = withMediaRoomLock(dir, () => gate.then(() => 1));
    assert.equal(await withMediaRoomLock(other, async () => "other room"), "other room", "rooms do not block each other");
    await held;
  });

  it("T-R12 a missing register with a switching, completed or rollback record is media_register_missing; an unswitched target leaves it legacy", async () => {
    const dir = base();
    const stateRoot = mediaRegisterPaths(dir).stateRoot;
    const store = createMigrationStateStore({ stateRoot });
    const create = (id, state) => store.create({
      id, state, space: "media", planDigest: `sha256:${"a".repeat(64)}`, source: { generation: LEGACY_MEDIA_GENERATION, versions: [] },
      target: { generation: "generation-media-a", fingerprintId: embeddingFingerprintId(fingerprintForProfile(NEW)) },
    });
    await create("media-m1", "planned");
    makeGeneration(dir, "generation-media-a", NEW);
    assert.equal(readRegister({ baseDbPath: dir }).present, false, "an unswitched target on disk is no reason to refuse");
    assert.equal(resolveMediaRoots({ baseDbPath: dir }).legacy, true);
    for (const state of ["switching", "completed", "rollback_planned", "rolling_back"]) {
      const probe = base();
      const probeStore = createMigrationStateStore({ stateRoot: mediaRegisterPaths(probe).stateRoot });
      await probeStore.create({
        id: "media-m2", state: "planned", space: "media", planDigest: `sha256:${"a".repeat(64)}`, source: { generation: LEGACY_MEDIA_GENERATION, versions: [] },
        target: { generation: "generation-media-a", fingerprintId: embeddingFingerprintId(fingerprintForProfile(NEW)) },
      });
      const path = join(mediaRegisterPaths(probe).controlDir, "reembedding-state.json");
      const file = JSON.parse(readFileSync(path, "utf8"));
      file.migrations["media-m2"].state = state;
      writeFileSync(path, JSON.stringify(file));
      assert.throws(() => readRegister({ baseDbPath: probe }), (error) => error.code === "media_register_missing", state);
      assert.equal(hasUnresolvedMigration({ baseDbPath: probe }), state !== "completed", `unresolved for ${state}`);
    }
    const broken = base();
    mkdirSync(mediaRegisterPaths(broken).controlDir, { recursive: true });
    writeFileSync(join(mediaRegisterPaths(broken).controlDir, "reembedding-state.json"), "{broken");
    assert.throws(() => readRegister({ baseDbPath: broken }), (error) => error.code === "media_register_missing", "an unreadable state proves nothing");
  });

  it("an unreadable state file with a register present counts as undecided (fail closed)", () => {
    const dir = base();
    writeRegister({ baseDbPath: dir, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a") });
    assert.equal(hasUnresolvedMigration({ baseDbPath: dir }), false, "no state file: nothing is open");
    writeFileSync(join(mediaRegisterPaths(dir).controlDir, "reembedding-state.json"), "{broken");
    assert.equal(hasUnresolvedMigration({ baseDbPath: dir }), true);
  });

  it("active profile: without a register the configuration decides, with one the register wins, mismatch is a flag, a missing profile is activeMissing", () => {
    const local = { embeddingProfiles: [OLD, NEW], endpoints: [] };
    const none = resolveActiveMediaProfile({ local, register: { present: false }, resolveProfile, pickMediaProfile });
    assert.deepEqual([none.source, none.profile.id, none.identity, none.mismatch, none.activeMissing], ["config", "media-old", null, false, false]);
    const register = { present: true, active: entryOf(NEW, "generation-media-a") };
    const won = resolveActiveMediaProfile({ local, register, resolveProfile, pickMediaProfile });
    assert.deepEqual([won.source, won.profile.id, won.configuredId, won.mismatch, won.activeMissing], ["register", "media-new", "media-old", true, false]);
    assert.equal(identityId(won.identity), identityId(identityOf(NEW)));
    const agree = resolveActiveMediaProfile({ local: { embeddingProfiles: [NEW], endpoints: [] }, register, resolveProfile, pickMediaProfile });
    assert.equal(agree.mismatch, false);
    const gone = resolveActiveMediaProfile({ local: { embeddingProfiles: [OLD], endpoints: [] }, register, resolveProfile, pickMediaProfile });
    assert.deepEqual([gone.profile, gone.activeMissing, gone.mismatch], [null, true, true]);
    assert.equal(identityId(gone.identity), identityId(identityOf(NEW)), "the identity stays the register's");
    const noLocal = resolveActiveMediaProfile({ local: null, register, resolveProfile, pickMediaProfile });
    assert.deepEqual([noLocal.profile, noLocal.activeMissing], [null, true]);
  });
});
