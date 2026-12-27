/**
 * Re-embedding of the media space (B1-9): planner, filtered second backend, row embedder from the blob copy, report, no_decoder.
 * Fake provider, fake ffmpeg (an injected runner), temp directories only; nothing is started or downloaded.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import { connect } from "@lancedb/lancedb";

import { MEDIA_VECTOR_DIM, mediaEmbeddingIdentity } from "../engine/store/media-db.js";
import { createMediaSpace } from "../lib/media/space.js";
import {
  MEDIA_REEMBEDDING_DRIVER_LIMITS, createMediaReembedding, mediaIdentityFromFingerprint, resolveMediaReembeddingRoots,
} from "../lib/media/reembed.js";
import { OGG_OPUS_PROBE_SAMPLE } from "../lib/media/transcode.js";
import { createMemoryMaintenanceGate } from "../lib/memory-maintenance-gate.js";
import { createReembeddingCoordinator } from "../lib/reembedding/coordinator.js";
import { createCopyDriver } from "../lib/reembedding/copy-driver.js";
import { normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { createLanceGenerationBackend, stableNonVectorRowHash } from "../lib/reembedding/lance-backend.js";
import { createReembeddingPlan } from "../lib/reembedding/planner.js";
import { accessFailure, createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "bernd";
const sha = (n) => n.toString(16).padStart(64, "0");
const JPEG = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg-${n}`)]);
const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WAVEfmt "), Buffer.from("wav-body-bytes")]);
const vec = (seed) => Array.from({ length: MEDIA_VECTOR_DIM }, (_, i) => Math.sin(seed * 3.1 + i * 0.21) / 5);
/** An endpoint that answers every request, also the probe sample, with one failure code. */
const down = (code) => ({ embedMedia: async () => ({ ok: false, code }), probeMedia: async () => ({ ok: false, code }) });
const sourceFp = normalizeEmbeddingFingerprint({
  provider: "local-inference", model: "gemma-old", revision: "r1", dimensions: 768, backend: "litert-lm", pooling: "mean",
  prefixScheme: JSON.stringify(["", "", "mean", null, { media: { modalities: ["image", "audio"], preprocessing: { edge: 1024 } } }]),
}, [{ path: "model", sha256: "a".repeat(64) }]);
const targetFp = normalizeEmbeddingFingerprint({
  provider: "local-inference", model: "gemma-new", revision: "r2", dimensions: 768, backend: "litert-lm", pooling: "mean",
  prefixScheme: JSON.stringify(["", "", "mean", null, { media: { modalities: ["image", "audio"], preprocessing: { edge: 1024 } } }]),
}, [{ path: "model", sha256: "b".repeat(64) }]);

describe("media re-embedding (spec v2 chapter 11)", () => {
  const spaces = [];
  const backends = [];
  after(async () => {
    for (const backend of backends) await backend.close().catch(() => {});
    for (const space of spaces) await space.shutdown().catch(() => {});
  });

  /** A media store with: 2 images, 1 wav, 1 ogg (needs ffmpeg), one row without blob (too_large), one with its blob removed, one with changed blob. */
  async function build({ ffmpeg = { enabled: false }, prepareOptions = {} } = {}) {
    const root = makeTempDir("media-reembed-");
    const base = join(root, "base");
    mkdirSync(base, { recursive: true });
    const space = createMediaSpace({
      config: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 10_000_000 } },
      baseDbPath: base,
      resolveIdentity: () => mediaIdentityFromFingerprint(sourceFp),
    });
    spaces.push(space);
    const row = (n, extra = {}) => ({
      sourceMessageId: `msg-${n}`, index: 0, mediaSha256: sha(n), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm",
      vector: vec(n), mime: "image/jpeg", fingerprintId: "old-fingerprint", ...extra,
    });
    const put = (n, bytes, ext, extra) => space.writeMedium(AGENT, { blob: { bytes, ext }, row: row(n, extra) });
    const written = {
      img1: await put(1, JPEG(1), "jpg"),
      img2: await put(2, JPEG(2), "jpg", { text: "Transkript", derivedTextSource: "host-transcript" }),
      wav: await put(3, WAV, "wav", { modality: "audio", mime: "audio/wav" }),
      ogg: await put(4, OGG_OPUS_PROBE_SAMPLE, "ogg", { modality: "audio", mime: "audio/ogg" }),
      big: await space.writeMedium(AGENT, { row: row(5, { blobState: "too_large" }) }),
      gone: await put(6, JPEG(6), "jpg"),
      changed: await put(7, JPEG(7), "jpg"),
    };
    const blobs = space.blobsFor(AGENT);
    blobs.remove(written.gone.blobPath);
    writeFileSync(join(blobs.agentRoot, written.changed.blobPath), "tampered");
    const roots = resolveMediaReembeddingRoots({ baseDbPath: base, stateRoot: join(root, "state") });
    const media = createMediaReembedding({ blobsFor: (id) => space.blobsFor(id), ffmpeg, prepareOptions });
    const backend = createLanceGenerationBackend({
      stateRoot: roots.stateRoot, activeRoot: roots.activeRoot, activeGeneration: "generation-active", activeFingerprint: sourceFp,
      sourceFilter: media.sourceFilter,
    });
    backends.push(backend);
    const calls = [];
    const provider = {
      async embedMedia(input) { calls.push(input); return { ok: true, vector: vec(100 + calls.length) }; },
      async probeMedia() { return { ok: true }; },
      async embedText() { return { ok: true, vector: vec(999) }; },
      async shutdown() {},
    };
    const stateStore = createMigrationStateStore({ stateRoot: roots.stateRoot, now: () => 1_000 });
    const coordinator = createReembeddingCoordinator({
      stateStore, backend,
      createTargetProvider: async () => provider,
      rowEmbedders: { media: media.rowEmbedder },
      plannerDependencies: {
        now: () => 1_000, randomBytes: () => Buffer.alloc(32, 8), statDisk: async () => ({ freeBytes: 1e12 }),
        probeTargetProvider: media.probeTargetProvider(provider), mediaSpace: media.mediaSpace,
      },
      runValidationProbes: media.runValidationProbes,
    });
    return { root, base, space, written, media, backend, calls, provider, stateStore, coordinator, roots };
  }

  it("the planner refuses the media space without the media dependency (as before)", async () => {
    const env = await build();
    await assert.rejects(
      createReembeddingPlan({ id: "m0", space: "media", target: { fingerprint: targetFp } }, {
        inventoryActiveGeneration: env.backend.inventoryActiveGeneration, statDisk: async () => ({ freeBytes: 1e12 }), probeTargetProvider: async () => vec(1),
      }),
      (error) => error.code === "space_not_supported",
    );
  });

  it("the plan counts what moves and what stays behind, with ids, and carries the report in its digest and the state record", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m1", space: "media", targetGeneration: "generation-media", target: { fingerprint: targetFp } });
    const report = planned.plan.media;
    assert.equal(report.rows.total, 7);
    assert.equal(report.rows.migratable, 3, "two images and the wav");
    assert.equal(report.rows.no_decoder, 1, "ogg without ffmpeg");
    assert.equal(report.rows.too_large, 1);
    assert.equal(report.rows.blob_missing, 1);
    assert.equal(report.rows.blob_changed, 1);
    assert.deepEqual(report.stayBehind.no_decoder.ids, [`${AGENT}:${env.written.ogg.id}`]);
    assert.equal(planned.plan.estimates.rows, 3, "the row count of the plan is the migratable count");
    assert.deepEqual(planned.record.receipts.media.rows, report.rows);
    assert.equal(planned.record.space, "media");
    const other = await createReembeddingPlan({ id: "m1", space: "media", targetGeneration: "generation-media", target: { fingerprint: targetFp } }, {
      inventoryActiveGeneration: env.backend.inventoryActiveGeneration, statDisk: async () => ({ freeBytes: 1e12 }), probeTargetProvider: async () => vec(1),
      now: () => 1_000, randomBytes: () => Buffer.alloc(32, 8), mediaSpace: { ...env.media.mediaSpace, report: () => ({ ...report, extra: 1 }) },
    });
    assert.notEqual(other.planDigest, planned.planDigest, "the report is part of the digest");
  });

  it("the plan names the identity in the shape of the media store", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m2", space: "media", target: { fingerprint: targetFp } });
    const expected = mediaEmbeddingIdentity({
      provider: "local-inference", model: "gemma-new", revision: "r2", backend: "litert-lm", artifacts: [{ path: "model", sha256: "b".repeat(64) }],
      normalization: targetFp.normalization, pooling: "mean", modalities: ["image", "audio"], preprocessing: { edge: 1024 },
    });
    assert.deepEqual(planned.plan.target.identity, expected);
    assert.equal(planned.plan.target.identity.dimension, MEDIA_VECTOR_DIM);
  });

  it("a plan with the wrong width or without a movable row is refused", async () => {
    const env = await build();
    const narrow = normalizeEmbeddingFingerprint({ provider: "local-inference", model: "narrow", revision: "r3", dimensions: 256 }, []);
    await assert.rejects(env.coordinator.plan({ id: "m3", space: "media", target: { fingerprint: narrow } }), (e) => e.code === "media_dimension");
    const empty = { ...env.media.mediaSpace, report: () => ({ rows: { migratable: 0 } }) };
    await assert.rejects(
      createReembeddingPlan({ id: "m4", space: "media", target: { fingerprint: targetFp } }, {
        inventoryActiveGeneration: env.backend.inventoryActiveGeneration, statDisk: async () => ({ freeBytes: 1e12 }), probeTargetProvider: async () => vec(1), mediaSpace: empty,
      }),
      (e) => e.code === "media_nothing_to_migrate",
    );
  });

  it("the legacy apply and resume refuse a media migration; only the copy driver runs it", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m5", space: "media", target: { fingerprint: targetFp } });
    await assert.rejects(env.coordinator.apply({ id: "m5", token: planned.confirmation.token }), (e) => e.code === "media_requires_driver");
    await assert.rejects(env.coordinator.resume({ id: "m5", token: planned.confirmation.token }), (e) => e.code === "media_requires_driver");
  });

  it("the driver copies only the movable rows from their blob copies, leaves the rest in the old table and validates", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m6", space: "media", targetGeneration: "generation-media", target: { fingerprint: targetFp } });
    const driver = createCopyDriver({
      coordinator: env.coordinator, stateStore: env.stateStore, backend: env.backend, maintenanceGate: createMemoryMaintenanceGate(),
      runValidationProbes: env.media.runValidationProbes, now: () => 1_000, limits: { ...MEDIA_REEMBEDDING_DRIVER_LIMITS, retryDelayMs: 0, batchRetries: 1 },
    });
    await driver.start({ id: "m6", token: planned.confirmation.token });
    await driver.whenIdle();
    const record = env.stateStore.get("m6");
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    assert.equal(record.receipts.validation.rows, 3);
    const ids = await env.backend.listTargetIds("generation-media", `${AGENT}/memories`);
    assert.deepEqual(ids, [env.written.img1.id, env.written.img2.id, env.written.wav.id].sort());
    const rows = await env.backend.readBackTargetRows("generation-media", `${AGENT}/memories`, ids);
    assert.ok(rows.every((row) => row.fingerprintId === planned.plan.target.fingerprintId));
    assert.equal(env.calls.length, 3, "one request per medium");
    assert.deepEqual(env.calls.map((call) => call.modality).sort(), ["audio", "image", "image"]);
    assert.ok(env.calls.every((call) => call.cls === "background"));
    // The old table is untouched: seven rows, old vectors, old fingerprint.
    const source = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, ids);
    assert.ok(source.every((row) => row.fingerprintId === "old-fingerprint"));
    const total = await env.space.store.withReadDb(AGENT, (db) => db.getById(env.written.ogg.id), null);
    assert.ok(total, "the row without decoder stays in the old space");
    // Blob copies were never touched by the generation.
    assert.ok(existsSync(join(env.space.blobsFor(AGENT).agentRoot, env.written.img1.blobPath)));
    assert.equal(driver.status("m6") !== null, true);
  });

  it("the fingerprint column does not enter the hash of a media row, and text rows hash as before", () => {
    const base = { id: "x", text: "t", memoryKind: "media", fingerprintId: "a" };
    assert.equal(stableNonVectorRowHash(base), stableNonVectorRowHash({ ...base, fingerprintId: "b" }));
    const text = { id: "x", text: "t", memoryKind: "memory", fingerprintId: "a" };
    assert.notEqual(stableNonVectorRowHash(text), stableNonVectorRowHash({ ...text, fingerprintId: "b" }));
  });

  it("with the ffmpeg switch an OGG/Opus copy becomes movable and is embedded as a WAV", async () => {
    const dir = makeTempDir("media-reembed-ffmpeg-");
    const binary = join(dir, "ffmpeg");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    const runs = [];
    const execFile = async (command, argv) => { runs.push(argv); writeFileSync(argv[argv.length - 1], WAV); return { stdout: "", stderr: "" }; };
    const env = await build({ ffmpeg: { enabled: true, path: binary }, prepareOptions: { execFile, wrappers: "off", tempRoot: dir } });
    const planned = await env.coordinator.plan({ id: "m7", space: "media", target: { fingerprint: targetFp } });
    assert.equal(planned.plan.media.rows.no_decoder, 0);
    assert.equal(planned.plan.media.rows.migratable, 4);
    const rows = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.ogg.id], { withVector: false });
    const out = await env.media.rowEmbedder({ record: planned.record, rows, provider: env.provider });
    assert.equal(runs.length, 1);
    assert.ok(runs[0].includes("ogg") && runs[0].includes("-f"), "the input format is forced from the sniff");
    assert.equal(env.calls[0].format, "wav");
    assert.deepEqual(Buffer.from(env.calls[0].bytes), WAV);
    assert.equal(out[0].fingerprintId, planned.plan.target.fingerprintId);
    assert.equal(out[0].vector.length, MEDIA_VECTOR_DIM);
  });

  it("an outage of the endpoint becomes EMBEDDER_UNAVAILABLE (waited out), a permanent refusal leaves the row behind", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m8", space: "media", target: { fingerprint: targetFp } });
    const rows = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.img1.id], { withVector: false });
    const outage = { embedMedia: async () => ({ ok: false, code: "no-candidate" }) };
    await assert.rejects(env.media.rowEmbedder({ record: planned.record, rows, provider: outage }), (e) => e.code === "EMBEDDER_UNAVAILABLE" && e.reason === "no-candidate");
    for (const code of ["http-502", "http-503", "http-504"]) {
      await assert.rejects(env.media.rowEmbedder({ record: planned.record, rows, provider: down(code) }), (e) => e.code === "EMBEDDER_UNAVAILABLE" && e.reason === code, code);
    }
    assert.deepEqual(env.media.excludedRows(), [], "an outage never excludes a row");
    const refused = { ...down("unsupported-format"), probeMedia: async () => ({ ok: true }) };
    assert.deepEqual(await env.media.rowEmbedder({ record: planned.record, rows, provider: refused }), [], "the row is left out, the batch does not fail");
    assert.deepEqual(env.media.excludedRows().map((row) => [row.id, row.reason]), [[env.written.img1.id, "unsupported-format"]]);
  });

  it("a text row with BigInt validity columns (int64 from LanceDB) hashes like the same row with Numbers instead of throwing", () => {
    const text = { id: "t1", text: "x", memoryKind: "text", validFrom: 0n, validUntil: 1_800_000_000_000n, createdAt: 5 };
    const plain = { ...text, validFrom: 0, validUntil: 1_800_000_000_000 };
    assert.equal(stableNonVectorRowHash(text), stableNonVectorRowHash(plain));
    assert.notEqual(stableNonVectorRowHash(text), stableNonVectorRowHash({ ...text, validUntil: 1n }));
    assert.doesNotThrow(() => stableNonVectorRowHash({ ...text, validUntil: 2n ** 70n }));
  });

  it("a rate limit, a request timeout or an unreadable answer is EMBEDDER_UNAVAILABLE and excludes no row", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m8b", space: "media", target: { fingerprint: targetFp } });
    const rows = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.img1.id], { withVector: false });
    for (const code of ["http-429", "http-408", "invalid-response"]) {
      const media = createMediaReembedding({ blobsFor: (id) => env.space.blobsFor(id), retryDelayMs: 0 });
      let calls = 0;
      const provider = { ...down(code), embedMedia: async () => { calls += 1; return { ok: false, code }; } };
      await assert.rejects(media.rowEmbedder({ record: planned.record, rows, provider }), (e) => e.code === "EMBEDDER_UNAVAILABLE", code);
      assert.equal(calls, 1, `${code} is not retried in a tight loop`);
      assert.deepEqual(media.excludedRows(), []);
    }
  });

  it("repeated failures of one medium wait between the attempts (with the abort signal) before the row is excluded", async () => {
    const env = await build();
    const waits = [];
    const media = createMediaReembedding({ blobsFor: (id) => env.space.blobsFor(id), retryDelayMs: 1234, sleep: async (ms) => { waits.push(ms); } });
    const planned = await env.coordinator.plan({ id: "m8c", space: "media", target: { fingerprint: targetFp } });
    const rows = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.img1.id], { withVector: false });
    const provider = { ...down("http-500"), probeMedia: async () => ({ ok: true }) };
    assert.deepEqual(await media.rowEmbedder({ record: planned.record, rows, provider }), []);
    assert.deepEqual(waits, [1234, 1234]);
    assert.equal(media.excludedRows().length, 1);
  });

  it("N57-C-2: failures of a medium count while the endpoint takes the sample, and are kept while the run waits for the endpoint", async () => {
    const env = await build();
    const waits = [];
    const media = createMediaReembedding({ blobsFor: (id) => env.space.blobsFor(id), retryDelayMs: 7, sleep: async (ms) => { waits.push(ms); } });
    const planned = await env.coordinator.plan({ id: "m8e", space: "media", target: { fingerprint: targetFp } });
    const rows = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.img1.id, env.written.img2.id], { withVector: false });
    const poison = (input) => Buffer.from(input.bytes).equals(JPEG(1));
    const sent = [];
    let up = false;
    const provider = {
      embedMedia: async (input) => {
        if (poison(input)) sent.push(up);
        return up && !poison(input) ? { ok: true, vector: vec(5) } : { ok: false, code: "timeout" };
      },
      probeMedia: async ({ modality, cls }) => {
        assert.deepEqual([modality, cls], ["image", "background"]);
        return up ? { ok: true } : { ok: false, code: "timeout" };
      },
    };
    const ordered = [env.written.img1.id, env.written.img2.id].map((id) => rows.find((row) => row.id === id));
    for (let round = 0; round < 5; round += 1) {
      await assert.rejects(media.rowEmbedder({ record: planned.record, rows: ordered, provider }), (e) => e.code === "EMBEDDER_UNAVAILABLE" && e.reason === "timeout");
    }
    assert.deepEqual(media.excludedRows(), [], "an outage excludes no row, however often the run asks");
    assert.deepEqual(sent, [false], "while the endpoint is down only the sample is sent again");
    up = true;
    const out = await media.rowEmbedder({ record: planned.record, rows: ordered, provider });
    assert.deepEqual(out.map((row) => row.id), [env.written.img2.id], "the other medium moves");
    assert.deepEqual(media.excludedRows().map((row) => [row.id, row.reason]), [[env.written.img1.id, "timeout"]]);
    assert.deepEqual(sent, [false, true, true]);
  });

  it("N65-C-3: media the endpoint embedded before it went away are not sent again", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m8h", space: "media", target: { fingerprint: targetFp } });
    const found = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.img1.id, env.written.img2.id], { withVector: false });
    const rows = [env.written.img1.id, env.written.img2.id].map((id) => found.find((row) => row.id === id));
    const sent = [];
    let up = false;
    const provider = { embedMedia: async ({ bytes }) => {
      const n = Buffer.from(bytes).equals(JPEG(1)) ? 1 : 2;
      if (n === 2 && !up) return { ok: false, code: "no-candidate" };
      sent.push(n);
      return { ok: true, vector: vec(n) };
    } };
    await assert.rejects(env.media.rowEmbedder({ record: planned.record, rows, provider }), (e) => e.code === "EMBEDDER_UNAVAILABLE");
    up = true;
    const out = await env.media.rowEmbedder({ record: planned.record, rows, provider });
    assert.deepEqual(out.map((row) => [row.id, row.vector]), [[rows[0].id, vec(1)], [rows[1].id, vec(2)]]);
    assert.deepEqual(sent, [1, 2]);
    await env.media.rowEmbedder({ record: planned.record, rows, provider });
    assert.deepEqual(sent, [1, 2, 1, 2], "kept for the interrupted block only");
  });

  it("N65-C-4: media whose block could not be written are not sent again, and a changed row keeps the fingerprint of its vector", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m8i", space: "media", targetGeneration: "generation-media", target: { fingerprint: targetFp } });
    let refused = 0;
    const driver = createCopyDriver({
      coordinator: env.coordinator, stateStore: env.stateStore, maintenanceGate: createMemoryMaintenanceGate(),
      backend: { ...env.backend, writeTargetBatch: async (...args) => { if ((refused += 1) === 1) throw accessFailure("target_access_failed", new Error("disk full")); return env.backend.writeTargetBatch(...args); } },
      runValidationProbes: env.media.runValidationProbes, now: () => 1_000, limits: { ...MEDIA_REEMBEDDING_DRIVER_LIMITS, retryDelayMs: 0 },
    });
    const run = async (step) => { await driver[step]({ id: "m8i", token: planned.confirmation.token }); await driver.whenIdle(); return env.stateStore.get("m8i"); };
    const stopped = await run("start");
    assert.deepEqual([stopped.state, stopped.error.code], ["running", "target_access_failed"]);
    assert.equal((await run("start")).state, "ready_to_switch");
    assert.equal(env.calls.length, 3, "one request per medium");
    await (await (await connect(join(env.roots.activeRoot, AGENT))).openTable("memories")).update({ where: `id = '${env.written.img1.id}'`, values: { summary: "changed" } });
    assert.equal((await run("catchUp")).state, "ready_to_switch");
    const [row] = await env.backend.readBackTargetRows("generation-media", `${AGENT}/memories`, [env.written.img1.id]);
    assert.deepEqual([row.summary, row.fingerprintId, env.calls.length], ["changed", planned.plan.target.fingerprintId, 3]);
  });

  it("a passing read error of the blob copy (EIO) is no exclusion, a vanished copy is", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m8d", space: "media", target: { fingerprint: targetFp } });
    const rows = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.img1.id], { withVector: false });
    const flaky = (code) => createMediaReembedding({ blobsFor: () => ({ read() { throw Object.assign(new Error("read"), { code }); } }) });
    const eio = flaky("EIO");
    await assert.rejects(eio.rowEmbedder({ record: planned.record, rows: rows.map((r) => ({ ...r, agentId: AGENT })), provider: env.provider }), (e) => e.code === "source_read_failed" && e.retryable === true);
    assert.deepEqual(eio.excludedRows(), []);
    const gone = flaky("ENOENT");
    assert.deepEqual(await gone.rowEmbedder({ record: planned.record, rows: rows.map((r) => ({ ...r, agentId: AGENT })), provider: env.provider }), []);
    assert.equal(gone.excludedRows()[0].reason, "blob_changed");
  });

  it("N59-C-6: a full disk during the preparation leaves no row behind", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m8f", space: "media", target: { fingerprint: targetFp } });
    const rows = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.img1.id], { withVector: false });
    // A file stands where the temp directory should be; the edge limit sends the image through ffmpeg.
    const blocked = join(makeTempDir("media-reembed-blocked-"), "file");
    writeFileSync(blocked, "x");
    const media = createMediaReembedding({
      blobsFor: (id) => env.space.blobsFor(id), ffmpeg: { enabled: true, path: process.execPath }, imageMaxEdgePx: 1,
      prepareOptions: { wrappers: "off", tempRoot: join(blocked, "tmp") },
    });
    await assert.rejects(media.rowEmbedder({ record: planned.record, rows, provider: env.provider }), (e) => e.code === "EMBEDDER_UNAVAILABLE" && e.reason === "unavailable");
    assert.deepEqual(media.excludedRows(), []);
  });

  it("N59-C-8: a timeout of ffmpeg is tried again in the same run, a medium that always hangs stays behind", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m8g", space: "media", target: { fingerprint: targetFp } });
    const rows = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.img1.id], { withVector: false });
    const run = async (hangs) => {
      let runs = 0;
      const pauses = [];
      const media = createMediaReembedding({
        blobsFor: (id) => env.space.blobsFor(id), ffmpeg: { enabled: true, path: process.execPath }, imageMaxEdgePx: 1, sleep: async (ms) => { pauses.push(ms); },
        prepareOptions: { wrappers: "off", execFile: async (_command, argv) => {
          runs += 1;
          if (runs <= hangs) throw Object.assign(new Error("killed"), { killed: true, signal: "SIGKILL", code: null });
          writeFileSync(argv.at(-1), env.space.blobsFor(AGENT).read(rows[0].blobPath));
          return { stdout: "", stderr: "" };
        } },
      });
      const out = await media.rowEmbedder({ record: planned.record, rows, provider: env.provider });
      return [out.length, runs, pauses.length, media.excludedRows().map(({ reason }) => reason)];
    };
    assert.deepEqual(await run(2), [1, 3, 2, []]);
    assert.deepEqual(await run(Infinity), [0, 3, 2, ["prepare_timeout"]]);
  });

  it("N55-B-5: a passing read error while a row is classified stops the scan and is not remembered; a changed copy stays behind", async () => {
    const env = await build();
    let fault = null;
    const media = createMediaReembedding({ blobsFor: (id) => {
      const blobs = env.space.blobsFor(id);
      return { ...blobs, read: (path) => { if (fault) throw Object.assign(new Error("read"), { code: fault }); return blobs.read(path); } };
    } });
    const backend = createLanceGenerationBackend({
      stateRoot: env.roots.stateRoot, activeRoot: env.roots.activeRoot, activeGeneration: "generation-active", activeFingerprint: sourceFp, sourceFilter: media.sourceFilter,
    });
    backends.push(backend);
    fault = "EMFILE";
    await assert.rejects(backend.listSourceIds(`${AGENT}/memories`), (error) => error.code === "source_read_failed" && error.retryable === true);
    fault = null;
    const { ids } = await backend.listSourceIds(`${AGENT}/memories`);
    assert.ok(ids.includes(env.written.img1.id), "the next scan takes the healthy medium");
    assert.equal(ids.includes(env.written.changed.id), false);
  });

  it("an endpoint that is not usable as configured (consent expired, URL refused) is EMBEDDER_UNAVAILABLE, not a fault of the row", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m9", space: "media", target: { fingerprint: targetFp } });
    const rows = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.img1.id], { withVector: false });
    for (const code of ["credential-rejected", "url-policy", "capability-missing", "no-credential"]) {
      const provider = { embedMedia: async () => ({ ok: false, code }) };
      await assert.rejects(env.media.rowEmbedder({ record: planned.record, rows, provider }), (e) => e.code === "EMBEDDER_UNAVAILABLE" && e.reason === code, code);
    }
  });

  it("the embedder takes the agent from the migration's tables, not from a foreign row, and refuses a changed copy", async () => {
    const env = await build();
    const planned = await env.coordinator.plan({ id: "m9", space: "media", target: { fingerprint: targetFp } });
    const [row] = await env.backend.readSourceRowsByIds(`${AGENT}/memories`, [env.written.img1.id], { withVector: false });
    await assert.rejects(env.media.rowEmbedder({ record: planned.record, rows: [{ ...row, agentId: "other" }], provider: env.provider }), (e) => e.code === "MEDIA_ROW_UNEMBEDDABLE");
    const [changed] = await env.space.store.withReadDb(AGENT, async (db) => [await db.getById(env.written.changed.id)], []);
    assert.deepEqual(await env.media.rowEmbedder({ record: planned.record, rows: [{ ...changed, agentId: AGENT }], provider: env.provider }), [], "a changed copy stays behind");
    assert.equal(env.media.excludedRows()[0].reason, "blob_changed");
    assert.equal(env.calls.length, 0);
  });

  it("the estimate counts files per modality and the bytes that would leave the machine", async () => {
    const env = await build();
    const estimate = await env.media.estimate({ backend: env.backend });
    assert.deepEqual(estimate.files, { image: 2, audio: 1 });
    assert.ok(estimate.estimatedMs.minMs > 0 && estimate.estimatedMs.maxMs >= estimate.estimatedMs.minMs);
    assert.ok(estimate.egressBytes > 0);
  });

  it("the roots keep media generations apart from the text state root", () => {
    // Absolute, platform-native inputs: the product joins what it is given (activeRoot = <base>/_media, stateRoot = <state>/media-space).
    const base = resolve("/data/db");
    const state = resolve("/data/state");
    const roots = resolveMediaReembeddingRoots({ baseDbPath: base, stateRoot: state });
    assert.equal(roots.activeRoot, join(base, "_media"));
    assert.equal(roots.stateRoot, join(state, "media-space"));
    assert.throws(() => resolveMediaReembeddingRoots({ baseDbPath: "", stateRoot: "/x" }));
  });

  it("nothing outside lib/media and the media tests imports the module, and the machine names no media file", () => {
    for (const file of ["lib/reembedding/planner.js", "lib/reembedding/coordinator.js", "lib/reembedding/lance-backend.js", "lib/reembedding/copy-driver.js"]) {
      const text = readFileSync(join(import.meta.dirname, "..", file), "utf8");
      assert.doesNotMatch(text, /from ["'][^"']*lib\/media|from ["']\.\.\/media\//, file);
    }
  });
});
