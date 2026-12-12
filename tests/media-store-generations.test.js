/**
 * Media store over generations (design media-switch-design.md 1.4 and 2.5): T-G1 to T-G7. The generation directory comes from the real
 * `createQuarantinedGeneration` of the Lance backend, not from a hand-made folder.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MEDIA_VECTOR_DIM } from "../engine/store/media-db.js";
import { fingerprintForProfile, normalizeProfile } from "../lib/local-inference/profiles.js";
import { embeddingFingerprintId } from "../lib/reembedding/fingerprint.js";
import { createLanceGenerationBackend } from "../lib/reembedding/lance-backend.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { identityId } from "../lib/providers/embedding-identity.js";
import { mediaIdentityFromFingerprint } from "../lib/media/reembed.js";
import { createMediaSpace } from "../lib/media/space.js";
import { LEGACY_MEDIA_GENERATION, mediaRegisterPaths, writeRegister } from "../lib/media/generation-register.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "bernd";
const profile = (id, sha) => normalizeProfile({
  id, model: `gemma-${id}`, backend: "llama-server", dimensions: MEDIA_VECTOR_DIM, artifactSha256: sha.repeat(64), media: { modalities: ["image", "audio"] },
});
const OLD = profile("media-old", "a");
const NEW = profile("media-new", "b");
const identityOf = (p) => mediaIdentityFromFingerprint(fingerprintForProfile(p));
const vec = (seed) => Array.from({ length: MEDIA_VECTOR_DIM }, (_, i) => Math.sin(seed * 3.1 + i * 0.21) / 5);
const JPEG = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg-${n}`)]);
const sha = (n) => n.toString(16).padStart(64, "0");
const entryOf = (p, generation) => {
  const fingerprint = fingerprintForProfile(p);
  return { generation, fingerprintId: embeddingFingerprintId(fingerprint), fingerprint: JSON.parse(JSON.stringify(fingerprint)), identityId: identityId(identityOf(p)), dimensions: MEDIA_VECTOR_DIM, migrationId: "media-m1", since: 1 };
};
const retainedOf = (p, generation, role) => {
  const { fingerprintId, fingerprint, identityId: id } = entryOf(p, generation);
  return { generation, role, fingerprintId, fingerprint, identityId: id, migrationId: "media-m1", strandedRows: 0, discardPending: false, discarding: false };
};
const tree = (root) => (existsSync(root) ? readdirSync(root, { recursive: true }).sort() : []);

describe("media store over generations", () => {
  const spaces = [];
  after(async () => { for (const space of spaces) await space.shutdown().catch(() => {}); });

  const open = (base, identity = () => identityOf(OLD), extra = {}) => {
    const space = createMediaSpace({ config: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 10_000_000 } }, baseDbPath: base, resolveIdentity: identity, ...extra });
    spaces.push(space);
    return space;
  };
  const put = (space, n, extra = {}) => space.writeMedium(AGENT, {
    blob: { bytes: JPEG(n), ext: "jpg" },
    row: { sourceMessageId: `msg-${n}`, index: 0, mediaSha256: sha(n), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm", vector: vec(n), mime: "image/jpeg", ...extra },
  });

  /** Legacy store with one row, plus a real media generation next to it (empty tables, identity table, manifest) and the register pointing at it. */
  async function fixture({ switchRegister = true } = {}) {
    const root = makeTempDir("media-generations-");
    const base = join(root, "base");
    mkdirSync(base, { recursive: true });
    const legacy = open(base);
    const old = await put(legacy, 1);
    await legacy.shutdown();
    const stateRoot = mediaRegisterPaths(base).stateRoot;
    mkdirSync(stateRoot, { recursive: true });
    const backend = createLanceGenerationBackend({ stateRoot, activeRoot: join(base, "_media"), activeGeneration: LEGACY_MEDIA_GENERATION, activeFingerprint: fingerprintForProfile(OLD) });
    const tables = (await backend.inventoryActiveGeneration())[0].tables;
    await backend.createQuarantinedGeneration({
      generation: "generation-media-a", fingerprintId: embeddingFingerprintId(fingerprintForProfile(NEW)), dimensions: MEDIA_VECTOR_DIM, tables, identity: identityOf(NEW), space: "media",
    });
    await backend.close();
    if (switchRegister) writeRegister({ baseDbPath: base, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a"), retained: [retainedOf(OLD, LEGACY_MEDIA_GENERATION, "previous")] });
    return { base, oldId: old.id, generationDir: join(stateRoot, "generations", "generation-media-a") };
  }

  it("T-G1 tablesRoot is _media without a register and the generation directory with one", async () => {
    const { base, generationDir } = await fixture({ switchRegister: false });
    const before = open(base);
    assert.equal(before.store.tablesRoot(AGENT), join(base, "_media"));
    assert.equal(before.builtEpoch(), 0);
    writeRegister({ baseDbPath: base, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a"), retained: [retainedOf(OLD, LEGACY_MEDIA_GENERATION, "previous")] });
    const after2 = open(base, () => null);
    assert.equal(after2.store.tablesRoot(AGENT), realpathSync(generationDir));
    assert.equal(after2.builtEpoch(), 1);
    assert.equal(before.store.tablesRoot(AGENT), join(base, "_media"), "the pinned store keeps its root (no rebuild in the process)");
    assert.equal(after2.activeSpaceId(), identityId(identityOf(NEW)), "the register's identity wins over the resolver");
  });

  it("T-G2 hasStore and reads never create anything", async () => {
    const { base } = await fixture();
    const space = open(base, () => null);
    const before = tree(base);
    assert.equal(space.store.hasStore(AGENT), true, "the empty generation table directory exists");
    assert.equal(space.store.hasStore("heisenberg"), false);
    assert.equal(await space.store.getRow("heisenberg", "11111111-1111-4111-8111-111111111111"), null);
    assert.equal(space.store.views().every((view) => view.hasStore("heisenberg") === false), true);
    assert.deepEqual(tree(base), before);
  });

  it("T-G3 blobs stay in _media/<agent>/blobs, rows of the generation read them through blobPath", async () => {
    const { base, generationDir } = await fixture();
    const space = open(base, () => null);
    const written = await put(space, 2);
    assert.ok(written.blobPath.length > 0);
    assert.ok(existsSync(join(base, "_media", AGENT, "blobs")));
    assert.ok(!existsSync(join(generationDir, AGENT, "blobs")), "a generation holds tables only");
    assert.ok(existsSync(join(generationDir, AGENT, "memories.lance")));
    const row = await space.store.getRow(AGENT, written.id);
    assert.deepEqual(space.readBlob(AGENT, row), JPEG(2));
  });

  it("T-G4 views: the active generation, the retained previous with the old identity, never a discarding one", async () => {
    const { base, oldId } = await fixture();
    const space = open(base, () => null);
    const views = space.store.views();
    assert.deepEqual(views.map((view) => [view.generation, view.role]), [["generation-media-a", "active"], [LEGACY_MEDIA_GENERATION, "previous"]]);
    assert.equal(identityId(views[1].identity()), identityId(identityOf(OLD)));
    assert.equal(identityId(views[0].identity()), identityId(identityOf(NEW)));
    assert.equal(await space.store.getRow(AGENT, oldId), null, "the active generation does not hold the old row");
    assert.equal((await views[1].withReadDb(AGENT, (db) => db.getById(oldId), null))?.id, oldId, "the retained view reads the old room");
    const old = readFileSync(mediaRegisterPaths(base).registerPath, "utf8");
    const file = JSON.parse(old);
    file.retained[0].discarding = true;
    writeFileSync(mediaRegisterPaths(base).registerPath, JSON.stringify(file));
    assert.deepEqual(space.store.views().map((view) => view.role), ["active"], "a view that is being discarded is out");
    assert.deepEqual(space.store.views({ includeTargets: true }).map((view) => view.role), ["active"]);
  });

  it("T-G4b an open target generation on disk is a target view", async () => {
    const { base } = await fixture({ switchRegister: false });
    const space = open(base);
    const roles = space.store.views({ includeTargets: true }).map((view) => [view.generation, view.role]);
    assert.deepEqual(roles, [[LEGACY_MEDIA_GENERATION, "active"], ["generation-media-a", "target"]]);
  });

  it("T-G5 seal refuses the writer with migration_switching, reads keep answering", async () => {
    const { base } = await fixture({ switchRegister: false });
    const space = open(base);
    const row = await put(space, 3);
    const blobs = tree(join(base, "_media", AGENT, "blobs"));
    space.seal("test");
    assert.equal(space.sealed(), true);
    await assert.rejects(() => put(space, 4), (error) => error.code === "migration_switching" && error.retryable === true);
    await assert.rejects(() => space.store.putRow(AGENT, { sourceMessageId: "m", index: 0, mediaSha256: sha(9), modality: "image", sessionKey: "k", origin: "dm", vector: vec(9) }), (error) => error.code === "migration_switching");
    assert.deepEqual(tree(join(base, "_media", AGENT, "blobs")), blobs, "a sealed write leaves no blob behind");
    assert.equal((await space.store.getRow(AGENT, row.id)).id, row.id);
    const external = open(base, undefined, { isSealed: () => "engine" });
    await assert.rejects(() => put(external, 5), (error) => error.code === "migration_switching");
  });

  it("T-G6 views read the register on every call, pools open lazily, delete and verify run after seal while putRow throws", async () => {
    const { base, oldId } = await fixture({ switchRegister: false });
    const space = open(base);
    assert.deepEqual(space.store.views().map((view) => view.role), ["active"]);
    assert.equal(space.builtEpoch(), 0);
    space.seal("switched");
    writeRegister({ baseDbPath: base, expectedEpoch: 0, active: entryOf(NEW, "generation-media-a"), retained: [retainedOf(OLD, LEGACY_MEDIA_GENERATION, "previous")] });
    const views = space.store.views();
    assert.deepEqual(views.map((view) => [view.generation, view.role]), [["generation-media-a", "active"], [LEGACY_MEDIA_GENERATION, "previous"]], "no rebuild: the next call sees the new register");
    assert.equal(space.builtEpoch(), 0, "the store itself was built before the switch (restart needed)");
    assert.equal(space.store.tablesRoot(AGENT), join(base, "_media"));
    await views[1].withWriteDb(AGENT, (db) => db.delete(oldId));
    assert.equal(await views[1].withReadDb(AGENT, (db) => db.getById(oldId), null), null, "a delete through the retained view works while sealed");
    await space.store.deleteRow(AGENT, oldId);
    await assert.rejects(() => put(space, 7), (error) => error.code === "migration_switching");
  });

  it("T-G7 an undecided switching record makes every access media_register_unresolved (retryable)", async () => {
    const { base } = await fixture({ switchRegister: false });
    const space = open(base);
    const store = createMigrationStateStore({ stateRoot: mediaRegisterPaths(base).stateRoot });
    await store.create({
      id: "media-m1", state: "planned", space: "media", planDigest: `sha256:${"a".repeat(64)}`, source: { generation: LEGACY_MEDIA_GENERATION, versions: [] },
      target: { generation: "generation-media-a", fingerprintId: embeddingFingerprintId(fingerprintForProfile(NEW)) },
    });
    const path = join(mediaRegisterPaths(base).controlDir, "reembedding-state.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.migrations["media-m1"].state = "switching";
    writeFileSync(path, JSON.stringify(file));
    const unresolved = (error) => error.code === "media_register_unresolved" && error.retryable === true;
    await assert.rejects(() => space.store.getRow(AGENT, "11111111-1111-4111-8111-111111111111"), unresolved);
    await assert.rejects(() => put(space, 8), unresolved);
    assert.throws(() => space.store.views(), unresolved);
    file.migrations["media-m1"].state = "failed";
    writeFileSync(path, JSON.stringify(file));
    assert.equal(await space.store.getRow(AGENT, "11111111-1111-4111-8111-111111111111"), null, "decided: the store answers again");
  });
});
