import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTempDir } from "./helpers/temp-dir.js";
import { readRuntimeSources } from "./helpers/runtime-sources.js";
import { createMediaWorker, classifyEmbedFailure, MEDIA_BACKOFF_MS, MEDIA_RETRY_DELAY_MS, MEDIA_HOUSEKEEPING_MS, MEDIA_TICK_MS } from "../engine/jobs/media-embed.js";
import { DESCRIPTION_MAX_CHARS, countDescribeTodos, enqueueDescribeTodo, describeRequestBody, listDescribeTodos, readDescription, runDescribePass } from "../engine/jobs/media-describe.js";
import { mediaEmbeddingIdentity, mediaRowId, MEDIA_VECTOR_DIM } from "../engine/store/media-db.js";
import { createMediaSpace } from "../lib/media/space.js";
import { enqueueMediaJob, listMediaJobs, mediaJobId, isMediaJobDeleted, isMediaSeen, countMediaJobs, markMediaRowDeleted, pruneMediaSeen, sweepMediaQueueTemp } from "../lib/media/queue.js";
import { createMediaLifecycle } from "../lib/media/delete.js";
import { OGG_OPUS_PROBE_SAMPLE } from "../lib/media/transcode.js";
import { sha256Hex } from "../lib/media/blob-store.js";
import { mediaProbeInput } from "../lib/local-inference/media-probe.js";
import { runMediaIntake, resetMediaIntakeCounters } from "../engine/capture/media-intake.js";
import { runReconcile } from "../lib/media/reconcile.js";
import { createMediaAdmin } from "../lib/media/admin.js";
import { runMediaCommand } from "../engine/commands/media-command.js";
import { createMediaWorkerBridge, pickMediaProfile, registerMediaWorker } from "../adapter/openclaw/register-media-worker.js";
import { JOB_NAMES } from "../engine/jobs/job-specs.js";
import { t } from "../lib/i18n.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const posix = process.platform !== "win32";
const AGENT = "main";
const DIRECT = "agent:main:telegram:default:direct:55500111";
const vec = (seed = 1) => Array.from({ length: MEDIA_VECTOR_DIM }, (_, i) => Math.sin(seed * 3.1 + i) / 5);
const identity = () => mediaEmbeddingIdentity({ provider: "local-inference", model: "embeddinggemma-300m-test", modalities: ["image", "audio"] });

function jpegBuf(w, h, tag = 0) { const b = Buffer.alloc(60, tag); Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]).copy(b); b.writeUInt16BE(h, 7); b.writeUInt16BE(w, 9); return b; }
const wavBuf = (tag = 0) => { const b = Buffer.alloc(64, tag); b.write("RIFF", 0); b.write("WAVE", 8); return b; };
const mp3Buf = () => Buffer.from([0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0]);

const LIMITS = { maxFileBytes: 10_000, maxAudioSeconds: 60, maxImagePixels: 4_000_000 };
const config = (extra = {}) => ({
  enabled: true, modalities: { image: true, audio: true }, capture: { mode: "on", sinceMs: 1_700_000_000_000, ...LIMITS, ...(extra.capture ?? {}) },
  blob: { maxBlobBytes: 5000, maxStoreBytes: 1_000_000, ...(extra.blob ?? {}) },
  ...(extra.describe ? { describe: extra.describe } : {}), ...(extra.transcode ? { transcode: extra.transcode } : {}), ...(extra.reconcile ? { reconcile: extra.reconcile } : {}),
});

const spaces = [];
after(async () => { for (const space of spaces) await space.shutdown().catch(() => {}); });

/** A worker over a real media store in a temp directory, with a fake embedder and a controllable clock. */
function setup({ raw = config(), embed, gate = null, runtime = null, extra = {} } = {}) {
  const root = makeTempDir("media-worker-");
  const base = join(root, "db");
  const state = join(root, "state");
  const ws = join(root, "workspace");
  const inbound = join(ws, "media", "inbound");
  mkdirSync(base, { recursive: true });
  mkdirSync(inbound, { recursive: true });
  mkdirSync(join(state, "media", "inbound", "tg-default"), { recursive: true });
  mkdirSync(join(state, "media", "inbound", "tg-other"), { recursive: true });
  const calls = [];
  const probes = [];
  const clock = { t: 1_800_000_000_000 };
  const embedder = {
    fingerprintId: "embedding:v1:sha256:test",
    embedMedia: async (input) => { calls.push({ modality: input.modality, format: input.format, mime: input.mime, cls: input.cls, bytes: input.bytes.length }); return embed ? embed(input, calls.length) : { ok: true, vector: vec(calls.length) }; },
    probeMedia: async (input) => { probes.push(input.modality); const result = embed ? await embed({ ...input, ...mediaProbeInput(input.modality) }, 0) : { ok: true }; return result.ok ? { ok: true } : result; },
  };
  const space = createMediaSpace({ config: raw, baseDbPath: base, resolveIdentity: identity, writeGate: gate });
  spaces.push(space);
  const worker = createMediaWorker({
    getConfig: () => raw, getSpace: async () => space, getEmbedder: () => embedder, getRuntime: () => runtime, baseDbPath: base, stateDir: state,
    gate, now: () => clock.t, ...extra,
  });
  const file = (name, bytes, dir = inbound) => { const p = join(dir, name); writeFileSync(p, bytes); return p; };
  const job = (path, over = {}) => {
    const msg = over.sourceMessageId === undefined ? "telegram:1:m1" : over.sourceMessageId;
    const index = over.mediaIndex ?? 0;
    const id = over.id ?? mediaJobId(AGENT, msg || `ts-${path}`, index);
    const body = {
      version: 1, id, agentId: AGENT, workspaceDir: ws, userPrincipal: "telegram:55500111", sessionKey: DIRECT, origin: "dm", chatKind: "direct",
      chatKey: "telegram:default:direct:55500111", sourceMessageId: msg, mediaIndex: index, role: "user", turnId: "t1", kind: "image", transcribedFlag: false,
      messageTimestamp: 1_800_000_000_000, ref: { type: "path", path }, hints: { contentType: "image/jpeg", durationMs: null, width: null, height: null, sizeBytes: null, mtimeMs: null },
      ...over,
    };
    delete body.mediaIndexOverride;
    return enqueueMediaJob(base, AGENT, body, { cap: 500, now: clock.t });
  };
  const rows = async () => space.store.withReadDb(AGENT, async (db) => db.table.query().toArray(), []);
  return { root, base, state, ws, inbound, calls, probes, clock, embedder, space, worker, file, job, rows };
}

describe("media worker: outcomes", () => {
  it("classifies the endpoint's failure codes: deferred, rejected, counted", () => {
    for (const code of ["no-candidate", "busy", "timeout", "transport", "no-runtime", "aborted", "http-503", "http-429", "http-404", "dns", "egress-blocked", "credential-rejected"]) assert.equal(classifyEmbedFailure(code), "deferred", code);
    for (const code of ["unsupported-format", "too-large", "invalid-input"]) assert.equal(classifyEmbedFailure(code), "rejected", code);
    for (const code of ["invalid-response", "dimension-mismatch"]) assert.equal(classifyEmbedFailure(code), "counted", code);
  });

  it("embeds an image: row, blob copy, job removed, seen marker kept, background class", async () => {
    const t = setup();
    const bytes = jpegBuf(800, 600);
    t.job(t.file("a.jpg", bytes));
    const summary = await t.worker.runOnce();
    assert.equal(summary.status, "ok");
    assert.equal(summary.agents[0].embedded, 1);
    assert.equal(countMediaJobs(t.base, AGENT), 0);
    assert.ok(isMediaSeen(t.base, AGENT, mediaJobId(AGENT, "telegram:1:m1", 0)), "the marker stays after the job is done");
    const [row] = await t.rows();
    assert.equal(row.modality, "image");
    assert.equal(row.mediaSha256, sha256Hex(bytes));
    assert.equal(row.sessionKey, DIRECT);
    assert.equal(row.origin, "dm");
    assert.equal(row.ownerUserId, "telegram:55500111");
    assert.equal(row.blobState, "ok");
    assert.equal(Number(row.width), 800);
    assert.equal(row.mime, "image/jpeg");
    assert.equal(row.fingerprintId, "embedding:v1:sha256:test");
    assert.deepEqual(t.space.readBlob(AGENT, row), bytes, "the copy is the image");
    assert.deepEqual(t.calls, [{ modality: "image", format: "wav", mime: "image/jpeg", cls: "background", bytes: bytes.length }]);
    assert.equal(t.worker.counters().embedded, 1);
  });

  it("N60-B-6: the damaged queue of one agent does not hold up the others", async () => {
    const t = setup();
    t.job(t.file("a.jpg", jpegBuf(800, 600)));
    for (const id of ["aaa", "zzz"]) {
      mkdirSync(join(t.base, ".media-queue", id), { recursive: true });
      writeFileSync(join(t.base, ".media-queue", id, "seen"), "a file instead of the folder");
    }
    const summary = await t.worker.runOnce();
    assert.equal(summary.status, "failed");
    assert.deepEqual(summary.agents.map(({ agentId, embedded }) => [agentId, embedded]), [[AGENT, 1]]);
  });

  it("takes nothing unless capture.mode is on (the blob limits exist only then)", async () => {
    const t = setup({ raw: config({ capture: { mode: "shadow" } }) });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    const summary = await t.worker.runOnce();
    assert.equal(summary.status, "capture_not_on");
    assert.equal(countMediaJobs(t.base, AGENT), 1);
    assert.deepEqual(t.calls, []);
  });

  it("the sniffed type decides: a WAV named .jpg for an image job is rejected, the job is gone, the marker stays", async () => {
    const t = setup();
    t.job(t.file("fake.jpg", wavBuf()));
    await t.worker.runOnce();
    assert.equal(countMediaJobs(t.base, AGENT), 0);
    assert.equal(t.worker.counters().rejected_type_mismatch, 1);
    assert.deepEqual(await t.rows(), []);
    assert.deepEqual(t.calls, []);
    assert.ok(isMediaSeen(t.base, AGENT, mediaJobId(AGENT, "telegram:1:m1", 0)));
  });

  it("a disabled modality or a video container is rejected, never embedded", async () => {
    const t = setup({ raw: { ...config(), modalities: { image: true, audio: false } } });
    t.job(t.file("a.wav", wavBuf()), { kind: "audio" });
    t.job(t.file("v.mp4", Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom"), Buffer.alloc(40)])), { kind: "image", sourceMessageId: "telegram:1:m2" });
    await t.worker.runOnce();
    assert.equal(t.worker.counters().rejected_modality_off, 1);
    assert.equal(t.worker.counters().rejected_format, 1);
    assert.deepEqual(t.calls, []);
  });

  it("OGG/Opus without ffmpeg is rejected as no_decoder: no row, no embedding, no copy", async () => {
    const t = setup();
    t.job(t.file("v.ogg", OGG_OPUS_PROBE_SAMPLE), { kind: "audio" });
    await t.worker.runOnce();
    assert.equal(t.worker.counters().rejected_no_decoder, 1);
    assert.deepEqual(await t.rows(), []);
    assert.deepEqual(t.calls, []);
    assert.equal(existsSync(join(t.base, "_media")), false, "nothing was created");
  });

  it("OGG/Opus with the ffmpeg switch: the throwaway WAV is embedded, the copy is the original OGG", { skip: process.platform === "win32" && "the fake ffmpeg is a shebang script, which Windows cannot execute" }, async () => {
    const dir = makeTempDir("media-worker-ffmpeg-");
    const script = join(dir, "ffmpeg");
    writeFileSync(script, `#!${process.execPath}\nconst fs = require("node:fs"); const a = process.argv.slice(2); const w = Buffer.alloc(64, 1); w.write("RIFF", 0); w.write("WAVE", 8); fs.writeFileSync(a[a.length - 1], w);\n`);
    chmodSync(script, 0o755);
    const raw = config({ transcode: { ffmpeg: true, ffmpegPath: script } });
    const t = setup({ raw, extra: { ffmpegOptions: { wrappers: "off" } } });
    t.job(t.file("v.ogg", OGG_OPUS_PROBE_SAMPLE), { kind: "audio", derivedText: "Hallo Welt", derivedTextSource: "host-transcript" });
    await t.worker.runOnce();
    const [row] = await t.rows();
    assert.equal(row.modality, "audio");
    assert.equal(t.calls[0].format, "wav");
    assert.deepEqual(t.space.readBlob(AGENT, row), OGG_OPUS_PROBE_SAMPLE, "the original OGG is kept");
    assert.equal(row.text, "Hallo Welt");
    assert.equal(row.derivedTextSource, "host-transcript");
    assert.equal(row.derivedTextMachine, true);
    assert.equal(row.sensitivitySource, "rules");
  });

  it("N59-C-6: a full disk during the preparation keeps the medium for another attempt", async () => {
    let full = true;
    const execFile = async (_command, argv) => {
      if (full) throw Object.assign(new Error("exit"), { code: 1, stderr: "No space left on device\n" });
      writeFileSync(argv.at(-1), wavBuf());
      return { stdout: "", stderr: "" };
    };
    const t = setup({ raw: config({ transcode: { ffmpeg: true, ffmpegPath: process.execPath } }), extra: { execFile, ffmpegOptions: { wrappers: "off" } } });
    t.job(t.file("v.ogg", OGG_OPUS_PROBE_SAMPLE), { kind: "audio" });
    await t.worker.runOnce();
    assert.deepEqual([countMediaJobs(t.base, AGENT), listMediaJobs(t.base, AGENT)[0]?.attempts, t.calls.length], [1, 1, 0]);
    full = false;
    t.clock.t += 10 * 60_000;
    await t.worker.runOnce();
    assert.equal((await t.rows()).length, 1);
  });

  it("N59-C-8: a timeout of ffmpeg is tried again, a medium that always hangs is dropped after maxAttempts", async () => {
    const killed = Object.assign(new Error("killed"), { killed: true, signal: "SIGKILL", code: null });
    const run = (hangs) => {
      let runs = 0;
      const execFile = async (_command, argv) => {
        runs += 1;
        if (runs <= hangs) throw killed;
        writeFileSync(argv.at(-1), wavBuf());
        return { stdout: "", stderr: "" };
      };
      const t = setup({ raw: config({ transcode: { ffmpeg: true, ffmpegPath: process.execPath } }), extra: { execFile, ffmpegOptions: { wrappers: "off" } } });
      t.job(t.file("v.ogg", OGG_OPUS_PROBE_SAMPLE), { kind: "audio" });
      return { t, runs: () => runs };
    };
    const busy = run(1);
    await busy.t.worker.runOnce();
    assert.equal(listMediaJobs(busy.t.base, AGENT)[0]?.attempts, 1);
    await busy.t.worker.runOnce();
    assert.equal(busy.runs(), 1, "the retry waits");
    busy.t.clock.t += 10 * 60_000;
    await busy.t.worker.runOnce();
    assert.equal((await busy.t.rows()).length, 1);

    const hanging = run(Infinity);
    for (let pass = 0; pass < 6; pass += 1) {
      await hanging.t.worker.runOnce();
      hanging.t.clock.t += 10 * 60_000;
    }
    assert.deepEqual([hanging.runs(), countMediaJobs(hanging.t.base, AGENT), hanging.t.worker.counters().dropped_prepare_timeout], [3, 0, 1]);
    assert.deepEqual(await hanging.t.rows(), []);
  });

  it("an instance that is unavailable defers: no attempt counted, the pass backs off, the job survives and goes through later", async () => {
    let up = false;
    const t = setup({ embed: (_input, n) => (up ? { ok: true, vector: vec(n) } : { ok: false, code: "no-candidate" }) });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    const first = await t.worker.runOnce();
    assert.equal(first.agents[0].deferred, "no-candidate");
    const [kept] = listMediaJobs(t.base, AGENT);
    assert.equal(kept.attempts, 0, "a deferral never burns an attempt");
    assert.equal(t.worker.counters().deferred_no_candidate, 1);
    const during = await t.worker.runOnce();
    assert.equal(during.agents[0].skipped, "backoff");
    assert.equal(t.calls.length, 1, "no request while backing off");
    up = true;
    t.clock.t += MEDIA_BACKOFF_MS.max + 1;
    await t.worker.runOnce();
    assert.equal(countMediaJobs(t.base, AGENT), 0);
    assert.equal((await t.rows()).length, 1);
  });

  it("a closed maintenance gate defers before the embedding request", async () => {
    let closed = true;
    const gate = (op) => { if (closed) throw Object.assign(new Error(`closed ${op}`), { code: "migration_switching" }); };
    const t = setup({ gate });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    const first = await t.worker.runOnce();
    assert.equal(first.agents[0].deferred, "maintenance");
    assert.deepEqual(t.calls, []);
    closed = false;
    t.clock.t += MEDIA_BACKOFF_MS.max + 1;
    await t.worker.runOnce();
    assert.equal((await t.rows()).length, 1);
  });

  it("blob_missing counts attempts with a delay and is dropped at the limit; no row is written", async () => {
    const t = setup();
    t.job(join(t.inbound, "gone.jpg"));
    await t.worker.runOnce();
    assert.equal(listMediaJobs(t.base, AGENT)[0].attempts, 1);
    await t.worker.runOnce();
    assert.equal(listMediaJobs(t.base, AGENT)[0].attempts, 1, "not again before the delay");
    for (let i = 0; i < 2; i += 1) { t.clock.t += MEDIA_RETRY_DELAY_MS + 1; await t.worker.runOnce(); }
    assert.equal(countMediaJobs(t.base, AGENT), 0);
    assert.equal(t.worker.counters().dropped_blob_missing, 1);
    assert.equal(t.worker.counters().blobMissing, 3);
    assert.deepEqual(await t.rows(), []);
  });

  it("an answer the endpoint cannot be repaired from counts an attempt, a bad request shape rejects", async () => {
    const t = setup({ embed: (input) => ({ ok: false, code: input.bytes.length === 60 ? "invalid-response" : "unsupported-format" }) });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    await t.worker.runOnce();
    assert.equal(listMediaJobs(t.base, AGENT)[0].attempts, 1);
    const u = setup({ embed: () => ({ ok: false, code: "unsupported-format" }) });
    u.job(u.file("a.jpg", jpegBuf(10, 10)));
    await u.worker.runOnce();
    assert.equal(countMediaJobs(u.base, AGENT), 0);
    assert.equal(u.worker.counters().rejected_unsupported_format, 1);
  });

  it("a row that exists already ends the job without a request (idempotent id from message, index and hash)", async () => {
    const t = setup();
    const p = t.file("a.jpg", jpegBuf(10, 10));
    t.job(p);
    await t.worker.runOnce();
    t.job(p, { id: "f".repeat(32) });
    const again = await t.worker.runOnce();
    assert.equal(again.agents[0].processed, 1);
    assert.equal(t.calls.length, 1, "the second job did not embed");
    assert.equal(t.worker.counters().duplicate, 1);
    assert.equal((await t.rows()).length, 1);
    assert.equal(countMediaJobs(t.base, AGENT), 0);
  });

  it("a job without a host message id gets a deterministic stand-in and is embedded", async () => {
    const t = setup();
    const p = t.file("a.jpg", jpegBuf(10, 10));
    t.job(p, { sourceMessageId: "" });
    await t.worker.runOnce();
    const [row] = await t.rows();
    assert.match(row.sourceMessageId, /^msg-[0-9a-f]{64}$/);
  });

  it("N55-B-6: `media retry` takes waiting jobs up at once, after a counted failure and after a deferral", async () => {
    for (const code of ["http-400", "no-candidate"]) {
      let up = false;
      const t = setup({ embed: async (_input, n) => (up ? { ok: true, vector: vec(n) } : { ok: false, code }) });
      t.job(t.file("a.jpg", jpegBuf(10, 10)));
      await t.worker.runOnce();
      up = true;
      await t.worker.runOnce();
      assert.equal(t.calls.length, 1, `${code}: a plain pass waits`);
      const admin = createMediaAdmin({ liveConfig: () => config(), writer: null, baseDbPath: t.base, worker: () => t.worker });
      assert.equal((await admin.apply({ operation: "queue", action: "retry", agent: AGENT })).code, "queue_retried");
      await t.worker.runOnce();
      assert.equal(t.calls.length, 2, code);
      assert.equal(countMediaJobs(t.base, AGENT), 0);
    }
  });

  it("N55-B-6: a retry during a pass runs a further pass, because the running one has chosen its jobs", async () => {
    let release;
    const open = new Promise((resolve) => { release = resolve; });
    const t = setup({ embed: async (_input, n) => { if (n === 1) { await open; return { ok: false, code: "http-400" }; } return { ok: true, vector: vec(n) }; } });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    const first = t.worker.runOnce();
    const retried = t.worker.retryNow({ agentId: AGENT });
    release();
    await first;
    assert.equal((await retried).agents[0].embedded, 1);
  });

  it("the store limit rejects without a row; a copy over maxBlobBytes keeps the row with blobState too_large", async () => {
    const t = setup({ raw: config({ blob: { maxBlobBytes: 100, maxStoreBytes: 100 } }) });
    t.job(t.file("a.jpg", jpegBuf(10, 10, 1)));
    t.job(t.file("b.jpg", jpegBuf(10, 10, 2)), { sourceMessageId: "telegram:1:m2" });
    t.job(t.file("c.jpg", Buffer.concat([jpegBuf(10, 10, 3), Buffer.alloc(200, 3)])), { sourceMessageId: "telegram:1:m3" });
    await t.worker.runOnce();
    const rows = await t.rows();
    assert.equal(rows.length, 2, "two rows: the stored copy and the reference-only row");
    const states = rows.map((row) => row.blobState).sort();
    assert.deepEqual(states, ["ok", "too_large"]);
    assert.equal(t.worker.counters().rejected_store_limit, 1, "the second copy would pass maxStoreBytes");
    const big = rows.find((row) => row.blobState === "too_large");
    assert.equal(big.blobPath, "");
  });

  it("hostRef: only inside the agent's own account; another account or a missing ref is rejected", async () => {
    const t = setup();
    writeFileSync(join(t.state, "media", "inbound", "tg-default", "photo-1.jpg"), jpegBuf(10, 10));
    writeFileSync(join(t.state, "media", "inbound", "tg-other", "photo-2.jpg"), jpegBuf(10, 10, 9));
    t.job("", { ref: { type: "hostRef", ref: "media://inbound/photo-1.jpg", accountDir: "tg-default" }, sourceMessageId: "telegram:1:h1" });
    t.job("", { ref: { type: "hostRef", ref: "media://inbound/photo-2.jpg", accountDir: "tg-other" }, sourceMessageId: "telegram:1:h2" });
    t.job("", { ref: { type: "weird" }, sourceMessageId: "telegram:1:h3" });
    await t.worker.runOnce();
    const rows = await t.rows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hostRef, "media://inbound/photo-1.jpg");
    assert.equal(t.worker.counters().rejected_foreign_account, 1);
    assert.equal(t.worker.counters().rejected_bad_ref, 1);
  });

  it("a path that became a symlink or leaves the roots is rejected at read time", { skip: !posix }, async () => {
    const t = setup();
    const real = t.file("real.jpg", jpegBuf(10, 10));
    const link = join(t.inbound, "link.jpg");
    symlinkSync(real, link);
    t.job(link);
    const outside = join(t.root, "outside.jpg");
    writeFileSync(outside, jpegBuf(10, 10, 4));
    t.job(outside, { sourceMessageId: "telegram:1:m2" });
    await t.worker.runOnce();
    assert.equal(t.worker.counters().rejected_path_symlink, 1);
    assert.equal(t.worker.counters().rejected_path_outside, 1);
    assert.deepEqual(await t.rows(), []);
  });

  it("a file over maxFileBytes is rejected before it is read", async () => {
    const t = setup({ raw: config({ capture: { maxFileBytes: 100 } }) });
    t.job(t.file("big.jpg", Buffer.concat([jpegBuf(10, 10), Buffer.alloc(500)])));
    await t.worker.runOnce();
    assert.equal(t.worker.counters().rejected_too_large, 1);
  });

  it("the intake of the hook feeds the worker end to end", async () => {
    resetMediaIntakeCounters();
    const t = setup();
    const p = t.file("e2e.jpg", jpegBuf(64, 48));
    const result = await runMediaIntake({
      config: config(), agentId: AGENT, baseDbPath: t.base, sessionKey: DIRECT, workspaceDir: t.ws, stateDir: t.state, provedUserPrincipal: "telegram:55500111",
      messages: [{ role: "user", content: "hi", timestamp: 1_800_000_000_000, __openclaw: { transport: { messageId: "m9" }, media: [{ path: p, kind: "image" }] } }],
    });
    assert.equal(result.counters.queued, 1);
    await t.worker.runOnce();
    const [row] = await t.rows();
    assert.equal(row.modality, "image");
    assert.equal(row.sessionKey, DIRECT);
  });
});

describe("media worker: lifecycle", () => {
  it("runOnce is single flight and withPaused skips and waits", async () => {
    let release;
    const gateOpen = new Promise((resolve) => { release = resolve; });
    const t = setup({ embed: async (_input, n) => { await gateOpen; return { ok: true, vector: vec(n) }; } });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    const first = t.worker.runOnce();
    const second = t.worker.runOnce();
    assert.strictEqual(first, second, "one pass at a time");
    for (let i = 0; i < 100 && t.calls.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(t.calls.length, 1, "the job is in the embedder now");
    let paused = false;
    const pausedRun = t.worker.withPaused(AGENT, async () => { paused = true; return 7; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(paused, false, "the pause waits for the running job");
    release();
    await first;
    assert.equal(await pausedRun, 7);
    t.job(t.file("b.jpg", jpegBuf(10, 10, 5)), { sourceMessageId: "telegram:1:m2" });
    const inside = await t.worker.withPaused(AGENT, () => t.worker.runOnce());
    assert.equal(inside.agents[0].skipped, "paused");
    assert.equal(countMediaJobs(t.base, AGENT), 1);
  });

  it("start() keeps exactly one unref'ed timer, a second start adds none, stop clears and aborts", async () => {
    const timers = [];
    const cleared = [];
    const setTimer = (fn, ms) => { const handle = { fn, ms, unrefd: false, unref() { this.unrefd = true; } }; timers.push(handle); return handle; };
    const t = setup({ extra: { setTimer, clearTimer: (h) => cleared.push(h) } });
    t.worker.start();
    t.worker.start();
    assert.equal(timers.length, 1);
    assert.ok(timers[0].unrefd);
    await t.worker.stop();
    assert.ok(cleared.includes(timers[0]));
    assert.equal((await t.worker.runOnce()).status, "stopped");
  });

  it("a tick runs a pass and schedules exactly the next timer", async () => {
    const timers = [];
    const setTimer = (fn, ms) => { const handle = { fn, ms, unref() {} }; timers.push(handle); return handle; };
    const t = setup({ extra: { setTimer, clearTimer() {} } });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    t.worker.start();
    timers[0].fn();
    for (let i = 0; i < 60 && timers.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await t.rows()).length, 1);
    assert.equal(timers.length, 2, "one timer per tick");
    await t.worker.stop();
  });

  it("housekeeping runs the lifecycle cleanup once per interval for a known workspace and prunes nothing else", async () => {
    const cleanups = [];
    const lifecycle = { runCleanup: async (input) => { cleanups.push(input); return { ok: true }; } };
    const t = setup({ extra: { getLifecycle: () => lifecycle, archiveDir: () => "/archive" } });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    await t.worker.runOnce();
    assert.equal(cleanups.length, 1);
    assert.deepEqual([cleanups[0].agentId, cleanups[0].archiveDir, cleanups[0].workspaceDir], [AGENT, "/archive", t.ws]);
    await t.worker.runOnce();
    assert.equal(cleanups.length, 1, "not again within the interval");
    t.clock.t += MEDIA_HOUSEKEEPING_MS + 1;
    await t.worker.runOnce();
    assert.equal(cleanups.length, 2);
  });

  it("status shows counters and queue sizes, never content", async () => {
    const t = setup();
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    const before = t.worker.status();
    assert.equal(before.agents[0].queued, 1);
    await t.worker.runOnce();
    const status = t.worker.status();
    assert.equal(status.counters.embedded, 1);
    assert.ok(!JSON.stringify(status).includes(t.root), "no path in the status");
  });
});

describe("media worker: review fixes", () => {
  it("the housekeeping of a pass may hard-delete an expired row through withPaused without waiting for its own pass", async () => {
    const raw = { ...config(), storage: { retentionDays: 1 } };
    let worker;
    const holder = {};
    const t = setup({
      raw,
      extra: {
        archiveDir: () => holder.archive,
        getLifecycle: () => holder.life,
      },
    });
    worker = t.worker;
    holder.archive = join(t.root, "archive");
    holder.life = createMediaLifecycle({
      getSpace: async () => t.space, baseDbPath: t.base, lockWaitMs: 0, now: () => Date.now() + 2 * 86_400_000,
      withWorkerPaused: (agentId, fn) => worker.withPaused(agentId, fn),
    });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    const result = await Promise.race([worker.runOnce(), new Promise((resolve) => setTimeout(() => resolve("HANG"), 8000))]);
    assert.notEqual(result, "HANG", "no deadlock");
    assert.equal(worker.counters().housekeeping, 1);
    assert.equal((await t.rows()).length, 0, "the expired row was deleted by the housekeeping");
    // stop() does not wait for a pass that waits for itself either
    await worker.stop();
  });

  const isBad = (input) => input.bytes.length === 60 && input.bytes[40] === 9;
  const badJpeg = () => { const bytes = jpegBuf(10, 10); bytes[40] = 9; return bytes; };
  /** Passes with the waiting times of a real worker; `restart` replaces the worker before each one. */
  async function passes(t, count, restart = null) {
    for (let i = 0; i < count; i += 1) {
      await (restart ? restart() : t.worker).runOnce();
      t.clock.t += MEDIA_BACKOFF_MS.max + 1;
    }
  }

  for (const code of ["timeout", "transport", "http-500", "http-504", "http-400"]) {
    it(`N57-C-2: a medium that always ends in ${code} holds up no other one and is dropped after its attempts, also across restarts`, async () => {
      const t = setup({ embed: (input) => (isBad(input) ? { ok: false, code } : { ok: true, vector: vec(3) }) });
      t.job(t.file("bad.jpg", badJpeg()), { sourceMessageId: "telegram:1:m1" });
      t.clock.t += 1;
      t.job(t.file("good.jpg", jpegBuf(10, 10, 5)), { sourceMessageId: "telegram:1:m2" });
      const restart = () => createMediaWorker({ getConfig: () => config(), getSpace: async () => t.space, getEmbedder: () => t.embedder, baseDbPath: t.base, stateDir: t.state, now: () => t.clock.t });
      await passes(t, 1, restart);
      assert.deepEqual([listMediaJobs(t.base, AGENT)[0].attempts, listMediaJobs(t.base, AGENT)[0].lastFailure], [0, code], "the first failure does not count, but it stays visible");
      await passes(t, 1, restart);
      assert.equal((await t.rows()).length, 1, "the good medium follows in the next pass");
      assert.equal(listMediaJobs(t.base, AGENT)[0].attempts, 1, "the endpoint took the sample, so this failure is the medium's");
      await passes(t, 2, restart);
      assert.equal(countMediaJobs(t.base, AGENT), 0, "alone in the queue it still comes to an end");
      assert.deepEqual([t.calls.length, t.probes.length], [5, 3]);
    });

    it(`N57-C-2: an endpoint that answers ${code} to everything uses up no medium, however long`, async () => {
      let up = false;
      const t = setup({ embed: () => (up ? { ok: true, vector: vec(3) } : { ok: false, code }), raw: config({ capture: { maxAttempts: 1 } }) });
      t.job(t.file("a.jpg", jpegBuf(10, 10)));
      await passes(t, 30);
      assert.deepEqual([listMediaJobs(t.base, AGENT)[0].attempts, t.calls.length], [0, 1], "after the first failure only the sample is sent");
      up = true;
      await passes(t, 1);
      assert.equal((await t.rows()).length, 1);
    });
  }

  it("N57-C-2: an endpoint that does not serve audio holds up no image", async () => {
    const t = setup({ embed: (input) => (input.modality === "audio" ? { ok: false, code: "no-candidate" } : { ok: true, vector: vec(3) }) });
    t.job(t.file("a.wav", wavBuf()), { kind: "audio", sourceMessageId: "telegram:1:m1" });
    t.clock.t += 1;
    t.job(t.file("b.jpg", jpegBuf(10, 10)), { sourceMessageId: "telegram:1:m2" });
    const first = await t.worker.runOnce();
    assert.deepEqual([first.agents[0].embedded, first.agents[0].deferred], [1, "no-candidate"]);
    assert.equal((await t.worker.runOnce()).agents[0].skipped, "backoff");
    assert.equal(t.worker.status().agents[0].backoffReason, "no-candidate");
    assert.equal(listMediaJobs(t.base, AGENT)[0].attempts, 0);
  });

  it("N57-C-2: more waiting recordings than one pass reads do not hide an image", async () => {
    const t = setup({ embed: (input) => (input.modality === "audio" ? { ok: false, code: "no-candidate" } : { ok: true, vector: vec(3) }) });
    const recording = t.file("a.wav", wavBuf());
    for (let i = 0; i < 201; i += 1) t.job(recording, { kind: "audio", sourceMessageId: `telegram:1:a${i}` });
    t.clock.t += 1;
    t.job(t.file("b.jpg", jpegBuf(10, 10)), { sourceMessageId: "telegram:1:m2" });
    assert.equal((await t.worker.runOnce()).agents[0].deferred, "no-candidate");
    assert.equal((await t.worker.runOnce()).agents[0].embedded, 1);
  });

  it("jobs of a chat kind that was switched off meanwhile are rejected, not embedded", async () => {
    const t = setup();
    t.job(t.file("g.jpg", jpegBuf(10, 10)), { chatKind: "group", sessionKey: "agent:main:telegram:default:group:-100123", origin: "group" });
    const r = await t.worker.runOnce();
    assert.equal(r.agents[0].embedded, 0);
    assert.equal(t.worker.counters().rejected_chat_kind_off, 1);
    assert.equal(t.calls.length, 0, "no byte left for the endpoint");
    assert.equal(countMediaJobs(t.base, AGENT), 0);
  });

  it("a medium whose row was deleted for good is not embedded again, also when its seen marker is gone", async () => {
    const t = setup();
    const bytes = jpegBuf(10, 10, 7);
    t.job(t.file("a.jpg", bytes), { sourceMessageId: "telegram:1:m9" });
    markMediaRowDeleted(t.base, AGENT, mediaRowId({ sourceMessageId: "telegram:1:m9", index: 0, mediaSha256: sha256Hex(bytes) }));
    await t.worker.runOnce();
    assert.equal(t.calls.length, 0);
    assert.equal(t.worker.counters().rejected_deleted, 1);
    assert.equal((await t.rows()).length, 0);
  });

  it("B1-13a: a deleted medium offered again after its seen marker was pruned is dropped by the worker before any endpoint call or write (the hook cannot hash, so this is the earliest check)", async () => {
    const t = setup();
    const bytes = jpegBuf(10, 10, 5);
    const file = t.file("a.jpg", bytes);
    t.job(file, { sourceMessageId: "telegram:1:m8" });
    await t.worker.runOnce();
    const embedded = t.calls.length;
    assert.ok(embedded > 0);
    const rowId = mediaRowId({ sourceMessageId: "telegram:1:m8", index: 0, mediaSha256: sha256Hex(bytes) });
    markMediaRowDeleted(t.base, AGENT, rowId);
    assert.ok(pruneMediaSeen(t.base, AGENT, { olderThanMs: 0, now: Date.now() + 1000 }) >= 1, "the seen marker is gone");
    t.job(file, { sourceMessageId: "telegram:1:m8" });
    assert.equal(countMediaJobs(t.base, AGENT), 1, "intake offers it again");
    await t.worker.runOnce();
    assert.equal(t.calls.length, embedded, "no endpoint call for the second offer");
    assert.equal(t.worker.counters().rejected_deleted, 1);
    assert.equal(countMediaJobs(t.base, AGENT), 0, "the job is removed, not retried");
    assert.equal(isMediaJobDeleted(t.base, AGENT, mediaJobId(AGENT, "telegram:1:m8", 0)), true, "the worker leaves the job tombstone for the intake (13a-13)");
  });

  it("a crash between job file and marker leaves a job without marker, never a marker without a job; stale temp files are swept", async () => {
    const t = setup();
    const id = mediaJobId(AGENT, "telegram:1:m3", 0);
    const dir = join(t.base, ".media-queue", AGENT);
    t.job(t.file("a.jpg", jpegBuf(10, 10)), { sourceMessageId: "telegram:1:m3" });
    assert.ok(readdirSync(dir).some((n) => n.endsWith(`-${id}.json`)));
    assert.ok(readdirSync(join(dir, "seen")).includes(id));
    const tmp = join(dir, "1800000000000-aa.json.1.2.tmp");
    writeFileSync(tmp, "{}");
    assert.equal(sweepMediaQueueTemp(t.base, AGENT, { now: Date.now() + 2 * 3_600_000 }), 1);
    assert.equal(existsSync(tmp), false);
  });

  it("N56-C-6: a job file that lost its content is swept with its marker; a readable job that waits long stays", async () => {
    const t = setup();
    const [lost, waiting] = ["telegram:1:lost", "telegram:1:waiting"].map((key) => mediaJobId(AGENT, key, 0));
    t.job(t.file("a.jpg", jpegBuf(10, 10)), { sourceMessageId: "telegram:1:lost" });
    t.job(t.file("b.jpg", jpegBuf(10, 10)), { sourceMessageId: "telegram:1:waiting" });
    const dir = join(t.base, ".media-queue", AGENT);
    writeFileSync(join(dir, readdirSync(dir).find((n) => n.endsWith(`-${lost}.json`))), "");
    assert.equal(sweepMediaQueueTemp(t.base, AGENT, { now: Date.now() }), 0, "not before the grace time");
    assert.equal(sweepMediaQueueTemp(t.base, AGENT, { now: Date.now() + 2 * 3_600_000 }), 1);
    assert.deepEqual([countMediaJobs(t.base, AGENT), isMediaSeen(t.base, AGENT, lost), isMediaSeen(t.base, AGENT, waiting)], [1, false, true]);
  });

  it("N59-B-4: a job file with JSON null is no job, does not stop the pass and is swept as well", async () => {
    const t = setup();
    const lost = mediaJobId(AGENT, "telegram:1:lost", 0);
    t.job(t.file("a.jpg", jpegBuf(10, 10)), { sourceMessageId: "telegram:1:lost" });
    t.job(t.file("b.jpg", jpegBuf(10, 10)), { sourceMessageId: "telegram:1:m2" });
    const dir = join(t.base, ".media-queue", AGENT);
    writeFileSync(join(dir, readdirSync(dir).find((n) => n.endsWith(`-${lost}.json`))), "null");
    assert.equal(listMediaJobs(t.base, AGENT).length, 1);
    await t.worker.runOnce();
    assert.equal((await t.rows()).length, 1);
    assert.equal(sweepMediaQueueTemp(t.base, AGENT, { now: Date.now() + 2 * 3_600_000 }), 1);
    assert.deepEqual([countMediaJobs(t.base, AGENT), isMediaSeen(t.base, AGENT, lost)], [0, false]);
  });

  it("a description request that never reached an endpoint does not use up the hourly window", async () => {
    const runtime = { requestJson: async () => ({ ok: false, code: "no-candidate" }) };
    const cfg = config({ describe: { enabled: true, maxPerHour: 1 } });
    const t = setup({ raw: cfg, runtime });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    await t.worker.runOnce();
    for (let i = 0; i < 4; i += 1) {
      const res = await runDescribePass({ agentId: AGENT, baseDbPath: t.base, space: t.space, runtime, config: cfg, now: () => t.clock.t });
      assert.equal(res.status, "deferred", `round ${i}`);
    }
  });
});

describe("media describe (option)", () => {
  const answer = (text) => ({ ok: true, endpointId: "e", status: 200, body: { choices: [{ message: { content: text, reasoning_content: "GEDANKEN" } }] } });
  const describeCfg = (extra = {}) => config({ describe: { enabled: true, maxPerHour: 2, ...extra } });

  it("off by default: an image row creates no todo; with the option it creates one", async () => {
    const off = setup();
    off.job(off.file("a.jpg", jpegBuf(10, 10)));
    await off.worker.runOnce();
    assert.equal(countDescribeTodos(off.base, AGENT), 0);
    const on = setup({ raw: describeCfg() });
    on.job(on.file("a.jpg", jpegBuf(10, 10)));
    await on.worker.runOnce();
    assert.equal(countDescribeTodos(on.base, AGENT), 1, "the pass embeds first; the description follows on the next one");
  });

  it("describes with the vision need, background class and no thinking, stores machine text with the rules classification", async () => {
    const requests = [];
    const runtime = { requestJson: async (use, request) => { requests.push({ use, request, body: request.body({ model: "gemma" }) }); return answer("Ein Hund auf einer Wiese."); } };
    const t = setup({ raw: describeCfg(), runtime });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    await t.worker.runOnce();
    await t.worker.runOnce();
    const [row] = await t.rows();
    assert.equal(row.text, "Ein Hund auf einer Wiese.");
    assert.equal(row.derivedTextSource, "image-description");
    assert.equal(row.derivedTextMachine, true);
    assert.equal(row.summary, "");
    assert.equal(row.sensitivitySource, "rules");
    assert.equal(row.modality, "image", "the update kept the media columns");
    assert.ok(row.blobPath);
    assert.equal(countDescribeTodos(t.base, AGENT), 0);
    const { use, request, body } = requests[0];
    assert.equal(use, "imageDescription");
    assert.equal(request.need, "vision");
    assert.equal(request.cls, "background");
    assert.equal(request.path, "/v1/chat/completions");
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    assert.match(body.messages[0].content[0].image_url.url, /^data:image\/jpeg;base64,/);
    assert.match(body.messages[0].content[1].text, /Rate keine Eigennamen/);
    assert.equal(body.model, "gemma");
  });

  it("the describe request carries the failure key describe:<rowId>, so one broken image counts once against the endpoint (13a-11)", async () => {
    const requests = [];
    const runtime = { requestJson: async (_use, request) => { requests.push(request); return answer("Ein Baum."); } };
    const t = setup({ raw: describeCfg(), runtime });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    await t.worker.runOnce();
    await t.worker.runOnce();
    const [row] = await t.rows();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].failureKey, `describe:${row.id}`);
  });

  it("a damaged or undecided register defers the description without a warning or an attempt (13a-15)", async () => {
    const runtime = { requestJson: async () => assert.fail("no request may leave") };
    const t = setup({ raw: describeCfg({ maxPerHour: 50 }), runtime });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    await t.worker.runOnce();
    for (const code of ["media_register_invalid", "media_register_unresolved"]) {
      const broken = { ...t.space, store: { ...t.space.store, getRow: async () => { throw Object.assign(new Error("register"), { code }); } } };
      const res = await runDescribePass({ agentId: AGENT, baseDbPath: t.base, space: broken, runtime, config: describeCfg({ maxPerHour: 50 }), now: () => t.clock.t });
      assert.deepEqual([res.status, res.reason], ["deferred", "register"]);
    }
    assert.equal(listDescribeTodos(t.base, AGENT)[0].attempts, 0);
  });

  it("only message.content is read, whitespace is collapsed and the text is cut to a fixed length", () => {
    assert.equal(readDescription(answer("  Zeile 1\n\nZeile 2  ").body), "Zeile 1 Zeile 2");
    assert.equal(readDescription({ choices: [{ message: { reasoning_content: "x" } }] }), "");
    assert.equal(readDescription(answer("a".repeat(5000)).body).length, DESCRIPTION_MAX_CHARS);
    assert.equal(readDescription({}), "");
    assert.equal(describeRequestBody({ bytes: Buffer.from("x"), mime: "image/png" }).model, undefined);
  });

  it("maxPerHour is kept in a file: a new worker does not reset it", async () => {
    const runtime = { requestJson: async () => answer("Beschreibung.") };
    const raw = describeCfg({ maxPerHour: 1 });
    const t = setup({ raw, runtime });
    t.job(t.file("a.jpg", jpegBuf(10, 10, 1)));
    t.job(t.file("b.jpg", jpegBuf(10, 10, 2)), { sourceMessageId: "telegram:1:m2" });
    await t.worker.runOnce();
    await t.worker.runOnce();
    assert.equal((await t.rows()).filter((row) => row.text).length, 1);
    assert.equal(countDescribeTodos(t.base, AGENT), 1);
    const fresh = createMediaWorker({ getConfig: () => raw, getSpace: async () => t.space, getEmbedder: () => t.embedder, getRuntime: () => runtime, baseDbPath: t.base, stateDir: t.state, now: () => t.clock.t });
    await fresh.runOnce();
    assert.equal(fresh.counters().describeRateLimited, 1, "the second worker sees the first one's request");
    t.clock.t += 3_600_001;
    await fresh.runOnce();
    assert.equal((await t.rows()).filter((row) => row.text).length, 2);
  });

  /** `count` images waiting for a description, oldest first, and a pass over a runtime that answers per image. */
  async function describing({ maxPerHour, count, fail }) {
    const raw = describeCfg({ maxPerHour });
    const t = setup({ raw });
    for (let i = 0; i < count; i += 1) { t.job(t.file(`${i}.jpg`, jpegBuf(10, 10, i + 1)), { sourceMessageId: `telegram:1:m${i}` }); t.clock.t += 1; }
    await createMediaWorker({ getConfig: () => ({ ...raw, describe: { enabled: true, maxPerHour } }), getSpace: async () => t.space, getEmbedder: () => t.embedder, baseDbPath: t.base, stateDir: t.state, now: () => t.clock.t++ }).runOnce();
    const [first] = listDescribeTodos(t.base, AGENT);
    const sent = [];
    const runtime = { requestJson: async (_use, request) => { sent.push(request.failureKey); const code = fail(request.failureKey, `describe:${first.rowId}`); return code ? { ok: false, code } : answer("Ein Bild."); } };
    const pass = () => runDescribePass({ agentId: AGENT, baseDbPath: t.base, space: t.space, runtime, config: raw, now: () => t.clock.t });
    return { t, first, sent, pass };
  }

  for (const code of ["timeout", "transport", "http-500"]) {
    it(`N57-C-2: an image whose description always ends in ${code} neither blocks the others nor uses up the hour, and comes to an end`, async () => {
      const { t, first, pass } = await describing({ maxPerHour: 3, count: 2, fail: (key, bad) => (key === bad ? code : "") });
      assert.equal((await pass()).status, "deferred");
      assert.equal((await pass()).status, "described", "the other image is next");
      assert.deepEqual(listDescribeTodos(t.base, AGENT).map((todo) => [todo.rowId, todo.attempts, todo.lastFailure]), [[first.rowId, 0, code]]);
      assert.equal((await pass()).status, "rate_limited", "a repeated try leaves the last place of the hour free");
      const statuses = [];
      for (let i = 0; i < 3; i += 1) { t.clock.t += 3_600_001; statuses.push((await pass()).status); }
      assert.deepEqual(statuses, ["failed", "failed", "failed"]);
      assert.equal(countDescribeTodos(t.base, AGENT), 0);
    });

    it(`N57-C-2: a vision endpoint that answers ${code} to everything uses up no description`, async () => {
      let up = false;
      const { t, sent, pass } = await describing({ maxPerHour: 50, count: 1, fail: () => (up ? "" : code) });
      for (let i = 0; i < 20; i += 1) { assert.equal((await pass()).status, "deferred"); t.clock.t += 3_600_001; }
      assert.equal(sent.filter((key) => key !== "describe:probe").length, 1);
      assert.equal(listDescribeTodos(t.base, AGENT)[0].attempts, 0);
      up = true;
      assert.equal((await pass()).status, "described");
    });
  }

  it("N59-B-4: todos that lost their content in a crash are still described, and their temporary files are swept", async () => {
    const raw = describeCfg({ maxPerHour: 10 });
    const runtime = { requestJson: async () => answer("Ein Bild.") };
    const t = setup({ raw });
    for (const i of [1, 2, 3]) t.job(t.file(`${i}.jpg`, jpegBuf(10, 10, i)), { sourceMessageId: `telegram:1:m${i}` });
    await t.worker.runOnce();
    const dir = join(t.base, ".media-queue", AGENT, "describe");
    const [empty, isNull] = readdirSync(dir).filter((name) => name !== "window.json");
    writeFileSync(join(dir, empty), "");
    writeFileSync(join(dir, isNull), "null");
    writeFileSync(join(dir, `${empty}.1.2.tmp`), "");
    for (let i = 0; i < 3; i += 1) {
      const res = await runDescribePass({ agentId: AGENT, baseDbPath: t.base, space: t.space, runtime, config: raw, now: () => t.clock.t });
      assert.equal(res.status, "described", `image ${i}`);
    }
    assert.equal(countDescribeTodos(t.base, AGENT), 0);
    assert.equal(sweepMediaQueueTemp(t.base, AGENT, { now: Date.now() + 2 * 3_600_000 }), 1);
    assert.deepEqual(readdirSync(dir), ["window.json"]);
  });

  it("N59-B-4: todos do not keep the worker in its fast rhythm once descriptions are switched off", async () => {
    const timers = [];
    let raw = describeCfg({ maxPerHour: 1 });
    const t = setup({ raw, extra: { getConfig: () => raw, setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; }, clearTimer() {} } });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    t.worker.start();
    const tick = async () => { const count = timers.length; timers.at(-1).fn(); while (timers.length === count) await new Promise((resolve) => setImmediate(resolve)); return timers.at(-1).ms; };
    assert.equal(await tick(), MEDIA_TICK_MS.busy);
    assert.equal(countDescribeTodos(t.base, AGENT), 1);
    raw = config();
    assert.equal(await tick(), MEDIA_TICK_MS.idle);
    await t.worker.stop();
  });

  it("an unreachable endpoint defers without burning the todo; a row with text or without a blob drops it", async () => {
    let up = false;
    const runtime = { requestJson: async () => (up ? answer("Text.") : { ok: false, code: "no-candidate" }) };
    const t = setup({ raw: describeCfg({ maxPerHour: 50 }), runtime });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    await t.worker.runOnce();
    const res = await runDescribePass({ agentId: AGENT, baseDbPath: t.base, space: t.space, runtime, config: describeCfg({ maxPerHour: 50 }), now: () => t.clock.t });
    assert.equal(res.status, "deferred");
    assert.equal(listDescribeTodos(t.base, AGENT)[0].attempts, 0);
    up = true;
    const done = await runDescribePass({ agentId: AGENT, baseDbPath: t.base, space: t.space, runtime, config: describeCfg({ maxPerHour: 50 }), now: () => t.clock.t });
    assert.equal(done.status, "described");
    const none = await runDescribePass({ agentId: AGENT, baseDbPath: t.base, space: t.space, runtime, config: describeCfg({ maxPerHour: 50 }), now: () => t.clock.t });
    assert.equal(none.status, "idle");
  });
});

describe("media reconcile (option)", () => {
  // Both layouts are the host's own: 2026.8 and, with a role column and compressed events, 2026.12.
  const HOST_LAYOUTS = {
    "2026.8": "session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT NOT NULL, created_at INTEGER NOT NULL",
    "2026.12": "session_id TEXT NOT NULL, seq INTEGER NOT NULL, event_json TEXT, created_at INTEGER NOT NULL, event_zstd BLOB, message_role TEXT",
  };
  async function fixture(rows, layout = "2026.12") {
    const { DatabaseSync } = await import("node:sqlite");
    const t = setup({ raw: config({ reconcile: { enabled: true } }) });
    const dir = join(t.state, "agents", AGENT, "agent");
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, "openclaw-agent.sqlite"));
    db.exec("CREATE TABLE session_windows (session_id TEXT NOT NULL PRIMARY KEY, session_key TEXT NOT NULL)");
    db.exec(`CREATE TABLE transcript_events (${HOST_LAYOUTS[layout]}, PRIMARY KEY (session_id, seq))`);
    const hasRole = HOST_LAYOUTS[layout].includes("message_role");
    const insert = db.prepare(`INSERT INTO transcript_events (session_id, seq, event_json, created_at${hasRole ? ", message_role" : ""}) VALUES (?, ?, ?, 1${hasRole ? ", ?" : ""})`);
    const window = db.prepare("INSERT OR IGNORE INTO session_windows (session_id, session_key) VALUES (?, ?)");
    db.exec("BEGIN");
    for (const [seq, [key, role, event]] of rows.entries()) {
      if (key) window.run(`window of ${key}`, key);
      insert.run(`window of ${key}`, seq, JSON.stringify(event), ...(hasRole ? [role] : []));
    }
    db.exec("COMMIT");
    db.close();
    return t;
  }
  const msg = (path, ts, id) => ({ message: { role: "user", content: "x", timestamp: ts, __openclaw: { transport: { messageId: id }, media: [{ path, kind: "image" }] } } });

  it("adds media of the window as jobs through the live intake and nothing outside the window", async () => {
    resetMediaIntakeCounters();
    const t0 = setup();
    const a = t0.file("old1.jpg", jpegBuf(10, 10, 1));
    const b = t0.file("old2.jpg", jpegBuf(10, 10, 2));
    const t = await fixture([[DIRECT, "user", msg(a, 1_800_000_000_100, "r1")], [DIRECT, "user", msg(b, 1_700_500_000_000, "r2")], [DIRECT, "assistant", msg(a, 1_800_000_000_200, "r3")]]);
    // The fixture's worker has its own directories; point the intake at the first setup's inbound files.
    const result = await runReconcile({
      config: config({ reconcile: { enabled: true } }), agentId: AGENT, baseDbPath: t.base, stateDir: t.state, workspaceDir: t0.ws, sinceMs: 1_799_000_000_000, untilMs: 1_801_000_000_000,
      provePrincipal: () => "telegram:55500111",
    });
    assert.equal(result.status, "done");
    assert.equal(result.withMedia, 2, "the assistant message is not read");
    assert.equal(result.counters.queued, 1);
    assert.equal(result.counters.outsideWindow, 1);
    assert.equal(countMediaJobs(t.base, AGENT), 1);
  });

  for (const layout of Object.keys(HOST_LAYOUTS)) {
    it(`N55-B-13: reads role and session key from the transcript layout of host ${layout}`, async () => {
      resetMediaIntakeCounters();
      const t0 = setup();
      const at = 1_800_000_000_000;
      const own = msg(t0.file("own.jpg", jpegBuf(10, 10, 1)), at + 1, "own");
      const answer = msg(t0.file("answer.jpg", jpegBuf(10, 10, 2)), at + 2, "answer");
      answer.message.role = "assistant";
      const lost = msg(t0.file("lost.jpg", jpegBuf(10, 10, 3)), at + 3, "lost");
      // A row without a role is not known to be an answer: the message itself says what it is.
      const t = await fixture([[DIRECT, null, own], [DIRECT, null, answer], ["", "user", lost]], layout);
      const keys = [];
      const result = await runReconcile({
        config: config({ reconcile: { enabled: true } }), agentId: AGENT, baseDbPath: t.base, stateDir: t.state, workspaceDir: t0.ws, sinceMs: at, untilMs: at + 1000,
        provePrincipal: (key) => { keys.push(key); return "telegram:55500111"; },
      });
      assert.deepEqual([result.status, result.withMedia, result.counters.queued, result.counters.skippedNoSessionKey], ["done", 2, 1, 1]);
      assert.deepEqual(keys, [DIRECT]);
    });
  }

  it("N55-B-11: reaches a window behind many older events, and says so when the limit ends the run", async () => {
    resetMediaIntakeCounters();
    const t0 = setup();
    const at = 1_800_000_000_000;
    const old = Array.from({ length: 20_001 }, () => [DIRECT, "user", { message: { role: "user", content: "x", timestamp: 1_700_500_000_000 } }]);
    const fresh = [1, 2, 3].map((n) => [DIRECT, "user", msg(t0.file(`n${n}.jpg`, jpegBuf(10, 10, n)), at + n, `n${n}`)]);
    const t = await fixture([...old, ...fresh]);
    const run = (limit) => runReconcile({
      config: config({ reconcile: { enabled: true } }), agentId: AGENT, baseDbPath: t.base, stateDir: t.state, workspaceDir: t0.ws, sinceMs: at, untilMs: at + 1000,
      provePrincipal: () => "telegram:55500111", ...(limit ? { limit } : {}),
    });
    const cut = await run(2);
    assert.deepEqual([cut.status, cut.counters.queued], ["truncated", 2]);
    const all = await run();
    assert.deepEqual([all.status, all.examined, all.withMedia, all.counters.queued], ["done", 20_004, 3, 1]);
    assert.equal(countMediaJobs(t.base, AGENT), 3);
  });

  it("N56-C-1: counts the messages of the window whose content the host moved to its archive, and is then not done", async () => {
    resetMediaIntakeCounters();
    const { DatabaseSync } = await import("node:sqlite");
    const t0 = setup();
    const at = 1_800_000_000_000;
    const t = await fixture([[DIRECT, "user", msg(t0.file("hot.jpg", jpegBuf(10, 10, 1)), at + 1, "hot")]]);
    const db = new DatabaseSync(join(t.state, "agents", AGENT, "agent", "openclaw-agent.sqlite"));
    db.exec("ALTER TABLE transcript_events ADD COLUMN navigation_type TEXT");
    const put = db.prepare("INSERT INTO transcript_events (session_id, seq, event_json, created_at, message_role, navigation_type) VALUES ('cold', ?, ?, ?, ?, ?)");
    put.run(1, null, at + 2, "user", "message");
    put.run(2, null, at + 3, "user", "message");
    put.run(3, null, at + 4, null, "session"); // no message
    put.run(4, null, at + 5, "assistant", "message");
    put.run(5, null, at - 1, "user", "message"); // written before the window begins
    put.run(6, null, at + 1000 + 2 * 86_400_000, "user", "message"); // long after its end
    const run = () => runReconcile({
      config: config({ reconcile: { enabled: true } }), agentId: AGENT, baseDbPath: t.base, stateDir: t.state, workspaceDir: t0.ws, sinceMs: at, untilMs: at + 1000,
      provePrincipal: () => "telegram:55500111",
    });
    const cold = await run();
    assert.deepEqual([cold.status, cold.examined, cold.counters.queued, cold.counters.skippedCold, cold.counters.skippedUnreadable], ["incomplete", 1, 1, 2, undefined]);
    put.run(7, "{broken", at + 6, "user", null);
    db.exec("DELETE FROM transcript_events WHERE session_id = 'cold' AND seq < 7");
    const unreadable = await run();
    assert.deepEqual([unreadable.status, unreadable.counters.skippedCold, unreadable.counters.skippedUnreadable], ["incomplete", undefined, 1]);
    db.exec("DELETE FROM transcript_events WHERE session_id = 'cold'");
    db.close();
    assert.equal((await run()).status, "done");
  });

  it("is off without reconcile.enabled, needs an explicit window and a proved user for direct chats", async () => {
    resetMediaIntakeCounters();
    const t = await fixture([[DIRECT, "user", msg("/nowhere/a.jpg", 1_800_000_000_100, "r1")]]);
    const off = await runReconcile({ config: config(), agentId: AGENT, baseDbPath: t.base, stateDir: t.state, sinceMs: 1 });
    assert.equal(off.status, "disabled");
    const noWindow = await runReconcile({ config: config({ reconcile: { enabled: true } }), agentId: AGENT, baseDbPath: t.base, stateDir: t.state });
    assert.equal(noWindow.status, "window_required");
    const noUser = await runReconcile({ config: config({ reconcile: { enabled: true } }), agentId: AGENT, baseDbPath: t.base, stateDir: t.state, sinceMs: 1_799_000_000_000, untilMs: 1_801_000_000_000, workspaceDir: t.ws });
    assert.equal(noUser.counters.skippedNoProvedUser, 1);
    assert.equal(countMediaJobs(t.base, AGENT), 0);
    const missing = await runReconcile({ config: config({ reconcile: { enabled: true } }), agentId: "heisenberg", baseDbPath: t.base, stateDir: t.state, sinceMs: 1 });
    assert.equal(missing.status, "no_database");
  });
});

describe("media command", () => {
  const format = (value) => ({ text: JSON.stringify(value) });
  it("status shows counters, run and reconcile go to the worker, a missing worker or unknown sub answers with text", async () => {
    const calls = [];
    const worker = {
      status: () => ({ counters: { embedded: 2 } }), runOnce: async (o) => { calls.push(["run", o]); return { status: "ok", agents: [{ agentId: "main", embedded: 3, deferred: null }] }; },
      reconcile: async (o) => { calls.push(["reconcile", o]); return { status: "done", examined: 4, withMedia: 1 }; },
    };
    const base = { locale: { lang: "de", tone: "neutral" }, worker, agentId: "main", formatJsonCommandResult: format };
    assert.match((await runMediaCommand({ ...base, sub: "status", tokens: ["media"] })).text, /"embedded":2/);
    assert.match((await runMediaCommand({ ...base, sub: "run", tokens: ["media", "run"] })).text, /eingebettet 3/);
    assert.deepEqual(calls[0], ["run", { agentId: "main" }]);
    assert.match((await runMediaCommand({ ...base, sub: "reconcile", tokens: ["media", "reconcile", "1700"] })).text, /geprüfte Ereignisse 4/);
    assert.deepEqual(calls[1], ["reconcile", { agentId: "main", sinceMs: 1700, untilMs: undefined }]);
    assert.match((await runMediaCommand({ ...base, sub: "reconcile", tokens: ["media", "reconcile"] })).text, /ausdrückliches Fenster/);
    assert.match((await runMediaCommand({ ...base, sub: "nope", tokens: ["media", "nope"] })).text, /Medienraum/);
    assert.match((await runMediaCommand({ ...base, worker: null, sub: "status", tokens: ["media"] })).text, /Medien-Worker läuft nicht/);
  });

  it("N56-C-1: the answer names the messages that were not examined, in both languages, and nothing when all were", async () => {
    let counters = { skippedCold: 3, skippedUnreadable: 1 };
    const answer = async (lang) => (await runMediaCommand({
      sub: "reconcile", tokens: ["media", "reconcile", "1700"], locale: { lang, tone: "neutral" }, agentId: "main", formatJsonCommandResult: format,
      worker: { reconcile: async () => ({ status: "incomplete", examined: 4, withMedia: 1, counters }) },
    })).text;
    assert.match(await answer("de"), /incomplete[^]*Archiv[^]*3 Nachricht[^]*Nicht lesbar[^]*1 Nachricht/);
    assert.match(await answer("en"), /incomplete[^]*archive[^]*3 message[^]*Unreadable[^]*1 message/);
    counters = { queued: 1 };
    assert.match(await answer("de"), /mit Medien 1\.\nEingereiht 1, schon bekannt 0, übersprungen 0\.$/);
  });

  it("the branch is no job: the registry keeps its 20 names, and the command source gates the branch", () => {
    assert.equal(JOB_NAMES.length, 20);
    assert.ok(!JOB_NAMES.some((name) => /media/.test(name)));
    const { plur1busCommand } = readRuntimeSources().engine;
    assert.match(plur1busCommand, /actionKey === "media" && cfg\?\.mediaSpace\?\.enabled === true/);
    assert.match(plur1busCommand, /await import\("\.\/media-command\.js"\)/);
    assert.ok(!/from "\.\/media-command\.js"/.test(plur1busCommand), "no static import");
    assert.match(plur1busCommand, /isHumanTurn\(agentContext\)\) return/);
  });
});

describe("media worker registration", () => {
  const SHA = "a".repeat(64);
  const mediaProfile = { id: "gemma-media", model: "embeddinggemma", backend: "litert-lm", dimensions: 768, artifactSha256: SHA, media: { modalities: ["image", "audio"] } };

  function fakeApi() {
    const handlers = new Map();
    const services = [];
    return { api: { registrationMode: "full", on: (name, handler) => handlers.set(name, handler), registerService: (service) => services.push(service) }, handlers, services };
  }
  const OWNER = Symbol.for("plur1bus.openclaw.mediaWorkerOwner");
  const handleOf = () => { const calls = []; return { calls, bindWorker: (w) => calls.push(w), space: async () => null, lifecycle: async () => null, assertWritable() {} }; };

  it("is dormant without the flag, in a partial registration and without a handle: no service, no hook, no owner", () => {
    const { api, handlers, services } = fakeApi();
    const bridge = createMediaWorkerBridge();
    assert.equal(registerMediaWorker({ api, cfg: {}, stateRoot: "/x", mediaSpaceHandle: handleOf(), bridge }), null);
    assert.equal(registerMediaWorker({ api, cfg: { mediaSpace: { enabled: false } }, stateRoot: "/x", mediaSpaceHandle: handleOf(), bridge }), null);
    assert.equal(registerMediaWorker({ api: { ...api, registrationMode: "setup-only" }, cfg: { mediaSpace: { enabled: true } }, stateRoot: "/x", mediaSpaceHandle: handleOf(), bridge }), null);
    assert.equal(registerMediaWorker({ api, cfg: { mediaSpace: { enabled: true } }, stateRoot: "/x", mediaSpaceHandle: null, bridge }), null);
    assert.equal(handlers.size + services.length, 0);
    assert.equal(globalThis[OWNER], undefined);
    assert.equal(bridge.resolveIdentity(), null);
  });

  it("picks the media profile of an enabled endpoint first, else the first profile with a media block", () => {
    const resolve = (local, id) => local.embeddingProfiles.find((p) => p.id === id) ?? null;
    const plain = { id: "text", media: undefined };
    assert.equal(pickMediaProfile(null, resolve), null);
    assert.equal(pickMediaProfile({ embeddingProfiles: [plain], endpoints: [] }, resolve), null);
    assert.equal(pickMediaProfile({ embeddingProfiles: [plain, mediaProfile], endpoints: [] }, resolve).id, "gemma-media");
    const other = { ...mediaProfile, id: "other" };
    assert.equal(pickMediaProfile({ embeddingProfiles: [mediaProfile, other], endpoints: [{ mediaEmbedding: { enabled: true, profile: "other" } }] }, resolve).id, "other");
  });

  it("one worker and one timer per state root across a double registration and a takeover; stop closes it", async () => {
    const root = makeTempDir("media-worker-reg-");
    const cfg = { mediaSpace: { enabled: true }, localInference: { embeddingProfiles: [mediaProfile] } };
    const timers = [];
    const workerOptions = { setTimer: (fn, ms) => { const h = { fn, ms, unref() {} }; timers.push(h); return h; }, clearTimer() {} };
    const bridgeA = createMediaWorkerBridge();
    const bridgeB = createMediaWorkerBridge();
    const a = fakeApi();
    const b = fakeApi();
    const handleA = handleOf();
    const handleB = handleOf();
    const first = registerMediaWorker({ api: a.api, cfg, host: { stateDir: root }, stateRoot: root, mediaSpaceHandle: handleA, bridge: bridgeA, workerOptions });
    const second = registerMediaWorker({ api: b.api, cfg, host: { stateDir: root }, stateRoot: root, mediaSpaceHandle: handleB, bridge: bridgeB, workerOptions });
    first.registerLifecycle();
    second.registerLifecycle();
    assert.deepEqual([...a.handlers.keys()], ["gateway_start", "gateway_stop"]);
    assert.equal(a.services.length, 1);
    try {
      await first.activate();
      await second.activate();
      assert.equal(timers.length, 1, "exactly one timer");
      assert.strictEqual(first.worker(), second.worker(), "one worker");
      assert.ok(bridgeA.resolveIdentity() && bridgeB.resolveIdentity(), "both generations get the media identity");
      assert.equal(bridgeA.resolveIdentity().dimension, 768);
      assert.equal(handleA.calls.at(-1), null, "the old engine no longer holds the worker");
      assert.strictEqual(handleB.calls.at(-1), second.worker());
      await second.worker().stop();
      await second.activate();
      assert.equal(timers.length, 2, "a worker stopped by the old engine's shutdown is started again by the successor, with one new timer");
      await b.handlers.get("gateway_stop")();
      assert.equal(second.worker(), null);
      assert.equal(globalThis[OWNER], undefined);
    } finally {
      if (globalThis[OWNER]) await globalThis[OWNER].worker.stop();
      delete globalThis[OWNER];
    }
  });

  it("T-S18 gateway start: the recovery of an undecided switch runs before the first worker job; a failure is logged as recovery_failed and the worker still starts; without the flag nothing runs", async () => {
    const waitFor = async (check) => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 5)); assert.ok(check(), "condition reached"); };
    const timerOptions = { setTimer: () => ({ unref() {} }), clearTimer() {} };
    const cfg = { mediaSpace: { enabled: true }, localInference: { embeddingProfiles: [mediaProfile] } };
    // Order: recovery first, then the worker is bound and started.
    const root = makeTempDir("media-worker-recover-");
    const events = [];
    const handle = { bindWorker: (w) => events.push(w ? "bind" : "unbind"), space: async () => null, lifecycle: async () => null, assertWritable() {} };
    const { api, handlers } = fakeApi();
    const reg = registerMediaWorker({ api, cfg, host: { stateDir: root }, stateRoot: root, mediaSpaceHandle: handle, bridge: createMediaWorkerBridge(), workerOptions: timerOptions });
    reg.setRecover(async () => { events.push("recover-start"); await new Promise((r) => setTimeout(r, 30)); events.push("recover-end"); });
    reg.registerLifecycle();
    try {
      handlers.get("gateway_start")();
      await waitFor(() => events.includes("bind"));
      assert.deepEqual(events.slice(0, 3), ["recover-start", "recover-end", "bind"]);
      await globalThis[OWNER].worker.stop();
      delete globalThis[OWNER];
      // A failing recovery is logged with its code and does not keep the worker from starting.
      const warnings = [];
      const failEvents = [];
      const failHandle = { bindWorker: (w) => failEvents.push(w ? "bind" : "unbind"), space: async () => null, lifecycle: async () => null, assertWritable() {} };
      const second = fakeApi();
      const failing = registerMediaWorker({
        api: second.api, cfg, host: { stateDir: root }, stateRoot: root, mediaSpaceHandle: failHandle, bridge: createMediaWorkerBridge(),
        logger: { warn: (m) => warnings.push(m) }, workerOptions: timerOptions,
      });
      failing.setRecover(async () => { throw Object.assign(new Error("boom"), { code: "media_register_unresolved" }); });
      failing.registerLifecycle();
      second.handlers.get("gateway_start")();
      await waitFor(() => failEvents.includes("bind"));
      assert.ok(warnings.some((m) => m === "plur1bus media worker: recovery_failed media_register_unresolved"), warnings.join("|"));
      await globalThis[OWNER].worker.stop();
      delete globalThis[OWNER];
    } finally {
      await globalThis[OWNER]?.worker.stop();
      delete globalThis[OWNER];
    }
    // Without `enabled: true` there is no registration, so nothing is hooked and no recovery can run.
    const off = fakeApi();
    const dormant = registerMediaWorker({ api: off.api, cfg: { mediaSpace: { enabled: false } }, host: { stateDir: root }, stateRoot: root, mediaSpaceHandle: handle, bridge: createMediaWorkerBridge() });
    assert.equal(dormant, null);
    assert.equal(off.handlers.size, 0);
    assert.equal(globalThis[OWNER], undefined);
  });

  it("without a media profile the store stays closed and a warning is logged", async () => {
    const root = makeTempDir("media-worker-noprofile-");
    const warnings = [];
    const bridge = createMediaWorkerBridge();
    const { api } = fakeApi();
    const reg = registerMediaWorker({
      api, cfg: { mediaSpace: { enabled: true } }, host: { stateDir: root }, stateRoot: root, mediaSpaceHandle: handleOf(), bridge,
      logger: { warn: (m) => warnings.push(m) }, workerOptions: { setTimer: () => ({ unref() {} }), clearTimer() {} },
    });
    try {
      await reg.activate();
      assert.equal(bridge.resolveIdentity(), null);
      assert.ok(warnings.some((m) => /no embedding profile/.test(m)));
    } finally {
      await globalThis[OWNER]?.worker.stop();
      delete globalThis[OWNER];
    }
  });
});

describe("off parity of package B1-7", () => {
  it("loading the registration, the command and the engine pulls in no media module and a dormant registration starts nothing", () => {
    const logFile = join(makeTempDir("media-worker-spy-"), "resolved.log");
    const hook = `import { appendFileSync } from "node:fs"; export async function resolve(specifier, context, next) { const out = await next(specifier, context); if (/\\/(lib\\/media\\/|engine\\/store\\/media-db\\.js|engine\\/jobs\\/media-|engine\\/commands\\/media-command|lib\\/providers\\/embedding-media-inference)/.test(out.url)) appendFileSync(${JSON.stringify(logFile)}, out.url + "\\n"); return out; }`;
    const script = `
      import { register } from "node:module";
      register("data:text/javascript," + encodeURIComponent(${JSON.stringify(hook)}), import.meta.url);
      const m = await import(${JSON.stringify(pathToFileURL(join(ROOT, "adapter/openclaw/register-media-worker.js")).href)});
      await import(${JSON.stringify(pathToFileURL(join(ROOT, "engine/commands/plur1bus-command.js")).href)});
      await import(${JSON.stringify(pathToFileURL(join(ROOT, "adapter/openclaw/plugin.js")).href)});
      const calls = []; let timers = 0; const real = globalThis.setTimeout; globalThis.setTimeout = (...a) => { timers += 1; return real(...a); };
      const api = { registrationMode: "full", on: () => calls.push("on"), registerService: () => calls.push("service") };
      const out = m.registerMediaWorker({ api, cfg: { mediaSpace: {} }, stateRoot: "/x", mediaSpaceHandle: {}, bridge: m.createMediaWorkerBridge() });
      process.stdout.write(JSON.stringify({ out, calls, timers }));
      process.exit(0);
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { out: null, calls: [], timers: 0 });
    assert.equal(existsSync(logFile) ? readFileSync(logFile, "utf8") : "", "", "no media module was resolved");
  });

  it("the plugin anchor and the gateway wiring only name the registration; the media modules are imported dynamically", () => {
    const { plugin, gateway, mediaWorker } = readRuntimeSources().adapter;
    assert.match(plugin, /registerMediaWorker\(\{/);
    assert.match(gateway, /mediaWorker\?\.registerLifecycle\(\)/);
    for (const source of [mediaWorker]) {
      const statics = source.split("\n").filter((line) => /^\s*import\s[^;]*from\s+["'][^"']*(lib\/media\/|engine\/jobs\/media|store\/media-db|embedding-media-inference)/.test(line));
      assert.deepEqual(statics, []);
    }
    assert.match(mediaWorker, /import\("\.\.\/\.\.\/engine\/jobs\/media-embed\.js"\)/);
  });
});

describe("wiring of package B1-7", () => {
  it("the engine pauses the worker for a hard delete, hands the gate to it and stops it before the pools close", () => {
    const engine = readFileSync(join(ROOT, "engine/create-engine.js"), "utf8");
    assert.match(engine, /withWorkerPaused: \(agentId, fn\) => \(mediaWorker\?\.withPaused \? mediaWorker\.withPaused\(agentId, fn\) : fn\(\)\)/);
    // The gate of the worker is the maintenance gate plus the seal of a switched media generation (B1-13); the engine's writeGate stays the plain one.
    assert.match(engine, /assertWritable: \(operation\) => \{\s*\n\s*memoryMaintenanceGate\.assertWritable\(operation\);\s*\n\s*if \(mediaSealedReason\)/);
    assert.match(engine, /writeGate: \(operation\) => memoryMaintenanceGate\.assertWritable\(operation\),\s*\n\s*logger: host\.logger,\s*\n\s*PoolClass: EngineAgentDbPool,\s*\n\s*isSealed: \(\) => mediaSealedReason/);
    assert.match(engine, /const worker = mediaWorker;\s*\n\s*mediaWorker = null;\s*\n\s*await worker\?\.stop\?\.\(\);/);
    assert.match(engine, /getMediaWorker: \(\) => mediaSpaceHandle\?\.worker\?\.\(\) \?\? null/);
  });

  it("the /state line exists in both languages and only the enabled worker adds it", () => {
    const line = (lang) => t("media.status.line", { lang, vars: { capture: "on", queued: 2, embedded: 5, rejected: 1, deferred: 0 } });
    assert.match(line("de"), /Medienraum: Aufnahme on, wartend 2, eingebettet 5, abgelehnt 1, zurückgestellt 0/);
    assert.match(line("en"), /Media space: capture on, queued 2, embedded 5/);
    const commands = readFileSync(join(ROOT, "adapter/openclaw/register-commands.js"), "utf8");
    assert.match(commands, /cfg\.mediaSpace\?\.enabled === true \? mediaWorker\?\.worker\(\)\?\.status\(\) : null/);
  });
});

describe("media worker: register states and the sealed store (B1-13)", () => {
  const { mkdirSync: mk, writeFileSync: wf } = { mkdirSync, writeFileSync };

  /** Ticks past the retry limit: a deferral must never count an attempt. */
  async function tickMany(t, times = 6) {
    for (let i = 0; i < times; i += 1) {
      t.clock.t += MEDIA_BACKOFF_MS.max + 1;
      await t.worker.runOnce();
    }
  }
  const attemptsOf = (t) => listMediaJobs(t.base, AGENT).map((job) => job.attempts);

  it("a sealed store defers before the embedding request, counts no attempt and keeps the job beyond maxAttempts; after a restart the job goes through", async () => {
    let sealed = true;
    const gate = (op) => { if (sealed) throw Object.assign(new Error(`sealed ${op}`), { code: "migration_switching", retryable: true }); };
    const t = setup({ extra: { gate } });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    await tickMany(t, 6);
    assert.deepEqual(t.calls, [], "no embedding request while sealed");
    assert.deepEqual(attemptsOf(t), [0], "no attempt counted");
    assert.equal(countMediaJobs(t.base, AGENT), 1);
    assert.equal(t.worker.status().counters.deferred_maintenance >= 1, true);
    sealed = false;
    await tickMany(t, 1);
    assert.equal((await t.rows()).length, 1);
  });

  it("media_register_invalid and media_register_unresolved are deferred without an attempt; a repaired register lets the job through", async () => {
    const t = setup();
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    const control = join(t.base, "_media-reembedding", "media-space", "control");
    mk(control, { recursive: true });
    // A store built over a damaged register (Variant A pins at the build): every access throws its code.
    wf(join(control, "active-generation.json"), "{broken");
    const space = createMediaSpace({ config: config(), baseDbPath: t.base, resolveIdentity: identity });
    spaces.push(space);
    const broken = createMediaWorker({ getConfig: () => config(), getSpace: async () => space, getEmbedder: () => t.embedder, getRuntime: () => null, baseDbPath: t.base, stateDir: t.state, now: () => t.clock.t });
    for (let i = 0; i < 5; i += 1) { t.clock.t += MEDIA_BACKOFF_MS.max + 1; await broken.runOnce(); }
    assert.deepEqual(t.calls, []);
    assert.deepEqual(attemptsOf(t), [0], "an invalid register is a wait, not a failed attempt");
    assert.ok(broken.status().counters.deferred_register >= 1);
    rmSync(join(control, "active-generation.json"));
    // An undecided switch (state file) refuses every access of an already built store.
    const { createMigrationStateStore } = await import("../lib/reembedding/state-store.js");
    const store = createMigrationStateStore({ stateRoot: join(t.base, "_media-reembedding", "media-space") });
    await store.create({ id: "media-m1", state: "planned", space: "media", planDigest: `sha256:${"a".repeat(64)}`, source: { generation: "generation-active", versions: [] }, target: { generation: "generation-media-a", fingerprintId: `embedding:v1:sha256:${"b".repeat(64)}` } });
    const stateFile = join(control, "reembedding-state.json");
    const file = JSON.parse(readFileSync(stateFile, "utf8"));
    file.migrations["media-m1"].state = "switching";
    wf(stateFile, JSON.stringify(file));
    await tickMany(t, 5);
    assert.deepEqual(t.calls, []);
    assert.deepEqual(attemptsOf(t), [0], "an undecided switch is a wait, not a failed attempt");
    file.migrations["media-m1"].state = "failed";
    wf(stateFile, JSON.stringify(file));
    await tickMany(t, 1);
    assert.equal((await t.rows()).length, 1, "once decided, the queued job goes through");
  });

  it("T-R10 the register names a profile the configuration lacks: the worker has no provider, writes no row and the store stays readable", async () => {
    const { fingerprintForProfile, normalizeProfile } = await import("../lib/local-inference/profiles.js");
    const { embeddingFingerprintId } = await import("../lib/reembedding/fingerprint.js");
    const { identityId } = await import("../lib/providers/embedding-identity.js");
    const { mediaIdentityFromFingerprint } = await import("../lib/media/reembed.js");
    const { writeRegister, LEGACY_MEDIA_GENERATION } = await import("../lib/media/generation-register.js");
    const gone = normalizeProfile({ id: "gone", model: "gemma-gone", backend: "llama-server", dimensions: MEDIA_VECTOR_DIM, artifactSha256: "c".repeat(64), media: { modalities: ["image", "audio"] } });
    const fingerprint = fingerprintForProfile(gone);
    const root = makeTempDir("media-worker-missing-profile-");
    writeRegister({
      baseDbPath: root, expectedEpoch: 0,
      active: { generation: LEGACY_MEDIA_GENERATION, fingerprintId: embeddingFingerprintId(fingerprint), fingerprint: JSON.parse(JSON.stringify(fingerprint)), identityId: identityId(mediaIdentityFromFingerprint(fingerprint)), dimensions: MEDIA_VECTOR_DIM, since: 1 },
    });
    const warnings = [];
    const bridge = createMediaWorkerBridge();
    const api = { registrationMode: "full", on() {}, registerService() {} };
    const other = { id: "other", model: "gemma-other", backend: "llama-server", dimensions: MEDIA_VECTOR_DIM, artifactSha256: "d".repeat(64), media: { modalities: ["image"] } };
    const reg = registerMediaWorker({
      api, cfg: { mediaSpace: { enabled: true }, localInference: { embeddingProfiles: [other] } }, host: { stateDir: root }, stateRoot: root,
      mediaSpaceHandle: { bindWorker() {}, space: async () => null, lifecycle: async () => null, assertWritable() {} }, bridge,
      logger: { warn: (m) => warnings.push(m) }, workerOptions: { setTimer: () => ({ unref() {} }), clearTimer() {} },
    });
    const OWNER_KEY = Symbol.for("plur1bus.openclaw.mediaWorkerOwner");
    try {
      const owner = await reg.activate();
      assert.equal(owner.provider, null, "no provider: the worker embeds nothing");
      assert.equal(identityId(bridge.resolveIdentity()), identityId(mediaIdentityFromFingerprint(fingerprint)), "the identity comes from the register, the store stays readable");
      assert.deepEqual(reg.profileState(), { source: "register", activeId: null, configuredId: "other", mismatch: true, activeMissing: true, registerCode: null });
      assert.ok(warnings.some((m) => /active_profile_missing/.test(m)));
      assert.ok(!warnings.some((m) => /gone|other|\/tmp/.test(m)), "the warning names no profile id and no path");
    } finally {
      await globalThis[OWNER_KEY]?.worker.stop();
      delete globalThis[OWNER_KEY];
    }
  });
});

describe("register-aware worker build (13a-7, 13a-8)", () => {
  const RAW = { id: "p1", model: "gemma-p1", backend: "llama-server", dimensions: MEDIA_VECTOR_DIM, artifactSha256: "e".repeat(64), media: { modalities: ["image", "audio"] } };
  const OWNER_KEY = Symbol.for("plur1bus.openclaw.mediaWorkerOwner");

  /** The real registration over a real store: returns the handle, the bridge, the owner and the warnings. */
  async function activate(t, { localProfiles = [RAW], warnings = [] } = {}) {
    const bridge = createMediaWorkerBridge();
    const api = { registrationMode: "full", on() {}, registerService() {} };
    const reg = registerMediaWorker({
      api, cfg: { mediaSpace: config(), localInference: { embeddingProfiles: localProfiles } }, host: { stateDir: t.state }, stateRoot: t.base,
      mediaSpaceHandle: { bindWorker() {}, space: async () => t.space, lifecycle: async () => null, assertWritable() {} }, bridge,
      logger: { warn: (m) => warnings.push(m) }, workerOptions: { setTimer: () => ({ unref() {} }), clearTimer() {}, now: () => t.clock.t },
    });
    const owner = await reg.activate();
    return { reg, bridge, owner, warnings };
  }
  const cleanup = async () => { await globalThis[OWNER_KEY]?.worker.stop(); delete globalThis[OWNER_KEY]; };
  const attempts = (t) => listMediaJobs(t.base, AGENT).map((job) => job.attempts);

  async function registerFor(base, raw) {
    const { fingerprintForProfile, normalizeProfile } = await import("../lib/local-inference/profiles.js");
    const { embeddingFingerprintId } = await import("../lib/reembedding/fingerprint.js");
    const { identityId } = await import("../lib/providers/embedding-identity.js");
    const { mediaIdentityFromFingerprint } = await import("../lib/media/reembed.js");
    const { writeRegister, LEGACY_MEDIA_GENERATION } = await import("../lib/media/generation-register.js");
    const profile = normalizeProfile(raw);
    const fingerprint = fingerprintForProfile(profile);
    const identityOfRegister = mediaIdentityFromFingerprint(fingerprint);
    writeRegister({
      baseDbPath: base, expectedEpoch: 0,
      active: { generation: LEGACY_MEDIA_GENERATION, fingerprintId: embeddingFingerprintId(fingerprint), fingerprint: JSON.parse(JSON.stringify(fingerprint)), identityId: identityId(identityOfRegister), dimensions: MEDIA_VECTOR_DIM, since: 1 },
    });
    return { identityOfRegister, identityId, fingerprintId: embeddingFingerprintId(fingerprint) };
  }

  it("T-R10 without a provider (the register names a profile the configuration lacks) a queued medium writes no row, books no attempt and the store stays readable", async () => {
    const t = setup();
    await registerFor(t.base, { ...RAW, id: "gone", model: "gemma-gone", artifactSha256: "c".repeat(64) });
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    try {
      const { owner } = await activate(t, { localProfiles: [{ ...RAW, id: "other", model: "gemma-other", artifactSha256: "d".repeat(64) }] });
      assert.equal(owner.provider, null);
      for (let i = 0; i < 4; i += 1) { t.clock.t += MEDIA_BACKOFF_MS.max + 1; await owner.worker.runOnce(); }
      assert.deepEqual(await t.rows(), [], "no row, and reading the store does not throw");
      assert.deepEqual(attempts(t), [0], "a missing provider is a wait, not a failed attempt");
      assert.ok(owner.worker.status().counters.deferred_no_embedder >= 1);
    } finally {
      await cleanup();
    }
  });

  it("a damaged register: no provider, no identity, the code in the profile state, and no warning names a path", async () => {
    const t = setup();
    const control = join(t.base, "_media-reembedding", "media-space", "control");
    mkdirSync(control, { recursive: true });
    writeFileSync(join(control, "active-generation.json"), "{broken");
    try {
      const { reg, bridge, owner, warnings } = await activate(t);
      assert.equal(owner.provider, null);
      assert.equal(bridge.resolveIdentity(), null);
      assert.deepEqual(reg.profileState(), { source: "config", activeId: null, configuredId: null, mismatch: false, activeMissing: false, registerCode: "media_register_invalid" });
      assert.ok(warnings.some((m) => /media_register_invalid/.test(m)));
      assert.ok(!warnings.some((m) => m.includes(t.base)));
    } finally {
      await cleanup();
    }
  });

  it("an active register with its profile in the configuration builds the provider and the identity of the register (not pickMediaProfile)", async () => {
    const t = setup();
    // Two profiles with a media block: pickMediaProfile would take the first; the register names the second.
    const second = { ...RAW, id: "p2", model: "gemma-p2", artifactSha256: "f".repeat(64) };
    const { identityOfRegister, identityId, fingerprintId } = await registerFor(t.base, second);
    try {
      const { reg, bridge, owner } = await activate(t, { localProfiles: [RAW, second] });
      assert.ok(owner.provider, "a provider exists");
      assert.equal(reg.profileState().source, "register");
      assert.equal(reg.profileState().mismatch, true, "the configuration would pick another profile than the register");
      assert.equal(reg.profileState().activeId, "p2", "the register's profile is named");
      assert.equal(reg.profileState().configuredId, RAW.id, "and the one the configuration would pick");
      assert.equal(owner.provider.fingerprintId, fingerprintId, "the provider is the register's profile, not the one the configuration picks");
      assert.equal(identityId(bridge.resolveIdentity()), identityId(identityOfRegister));
    } finally {
      await cleanup();
    }
  });

  it("T-R9 without a register file the identity the build puts on the bridge equals the identity a register of the same profile carries", async () => {
    const t = setup();
    const { fingerprintForProfile, normalizeProfile } = await import("../lib/local-inference/profiles.js");
    const { identityId } = await import("../lib/providers/embedding-identity.js");
    const { mediaIdentityFromFingerprint } = await import("../lib/media/reembed.js");
    try {
      const { reg, bridge } = await activate(t);
      assert.equal(reg.profileState().source, "config");
      assert.equal(identityId(bridge.resolveIdentity()), identityId(mediaIdentityFromFingerprint(fingerprintForProfile(normalizeProfile(RAW)))));
    } finally {
      await cleanup();
    }
  });
});

describe("media queue: full counter (B1-13)", () => {
  it("counts the refusals at the cap for the status; the cap stays 200", async () => {
    const { countMediaQueueFull, MEDIA_QUEUE_CAP } = await import("../lib/media/queue.js");
    assert.equal(MEDIA_QUEUE_CAP, 200);
    const base = makeTempDir("media-queue-full-");
    const job = (n) => ({ id: mediaJobId("main", `m${n}`, 0) });
    assert.equal(countMediaQueueFull(base, "main"), 0);
    assert.equal(enqueueMediaJob(base, "main", job(1), { cap: 1 }).status, "queued");
    assert.equal(enqueueMediaJob(base, "main", job(2), { cap: 1 }).status, "full");
    assert.equal(enqueueMediaJob(base, "main", job(3), { cap: 1 }).status, "full");
    assert.equal(enqueueMediaJob(base, "main", job(1), { cap: 1 }).status, "duplicate", "a duplicate is no refusal");
    assert.equal(countMediaQueueFull(base, "main"), 2);
    assert.equal(countMediaQueueFull(base, "other"), 0);
  });

  it("N58-C-4: waiting jobs of one kind do not turn the other kind away", () => {
    const base = makeTempDir("media-queue-kinds-");
    let n = 0;
    const put = (kind) => enqueueMediaJob(base, "main", { id: mediaJobId("main", `m${++n}`, 0), kind }, { cap: 2 }).status;
    assert.deepEqual(["image", "image", "image", "audio", "audio", "audio", "image"].map(put), ["queued", "queued", "full", "queued", "queued", "full", "full"]);
    const damaged = makeTempDir("media-queue-damaged-");
    const id = mediaJobId("main", "x", 0);
    enqueueMediaJob(damaged, "main", { id, kind: "image" }, { cap: 1 });
    writeFileSync(join(damaged, ".media-queue", "main", listMediaJobs(damaged, "main")[0].file), "{");
    assert.equal(enqueueMediaJob(damaged, "main", { id: mediaJobId("main", "y", 0), kind: "audio" }, { cap: 1 }).status, "full");
  });
});

describe("N65-F-4 a switched-off workspace", () => {
  it("keeps its jobs without an attempt while other workspaces are served, and goes on afterwards", async () => {
    let off = true;
    const t = setup({ extra: { isWorkspaceOff: ({ workspaceDir }) => off && workspaceDir.endsWith("workspace") } });
    const other = join(t.root, "other");
    mkdirSync(join(other, "media", "inbound"), { recursive: true });
    t.job(t.file("a.jpg", jpegBuf(10, 10, 1)));
    t.job(t.file("b.jpg", jpegBuf(10, 10, 2), join(other, "media", "inbound")), { sourceMessageId: "telegram:1:m2", workspaceDir: other });
    const first = await t.worker.runOnce();
    assert.deepEqual([first.agents[0].embedded, first.agents[0].deferred, t.calls.length], [1, null, 1]);
    for (let i = 0; i < 4; i += 1) assert.equal((await t.worker.retryNow({ agentId: AGENT })).agents[0].skipped, "workspace_disabled");
    const [waiting] = listMediaJobs(t.base, AGENT);
    assert.equal(waiting.workspaceDir, t.ws);
    assert.equal(waiting.attempts ?? 0, 0);
    assert.equal(t.calls.length, 1);
    off = false;
    assert.equal((await t.worker.runOnce()).agents[0].embedded, 1);
    assert.equal(countMediaJobs(t.base, AGENT), 0);
  });

  it("does not hide the jobs behind it, and a switch during the pass counts at once", async () => {
    let off = false;
    const t = setup({ embed: () => { off = true; return { ok: true, vector: vec(1) }; }, extra: { isWorkspaceOff: ({ workspaceDir }) => workspaceDir === "/gone" || off } });
    for (let i = 0; i < 230; i += 1) t.job("/gone/x.jpg", { id: `a${String(i).padStart(31, "0")}`, workspaceDir: "/gone" });
    t.job(t.file("a.jpg", jpegBuf(10, 10, 1)), { id: "b".repeat(32) });
    t.job(t.file("b.jpg", jpegBuf(10, 10, 2)), { id: "c".repeat(32), sourceMessageId: "telegram:1:m2" });
    assert.equal((await t.worker.runOnce()).agents[0].embedded, 1);
    assert.equal(countMediaJobs(t.base, AGENT), 231);
  });

  it("rests at the idle pace and describes no image either", async () => {
    let asked = 0;
    const delays = [];
    const ticks = [];
    const t = setup({
      raw: config({ describe: { enabled: true, maxPerHour: 10 } }), runtime: { requestJson: async () => { asked += 1; return { ok: false, code: "busy" }; } },
      extra: { isWorkspaceOff: () => true, setTimer: (fn, delay) => { delays.push(delay); ticks.push(fn); return {}; }, clearTimer: () => {} },
    });
    t.job(t.file("a.jpg", jpegBuf(10, 10, 1)));
    enqueueDescribeTodo(t.base, AGENT, { rowId: "d4563cc9-7611-4528-992a-075f8889a001", workspaceDir: t.ws }, { now: t.clock.t });
    t.worker.start();
    ticks[0]();
    while (delays.length < 2) await new Promise((resolve) => setImmediate(resolve));
    await t.worker.stop();
    assert.deepEqual(delays, [MEDIA_TICK_MS.first, MEDIA_TICK_MS.idle]);
    assert.equal(asked, 0);
    assert.deepEqual([countMediaJobs(t.base, AGENT), countDescribeTodos(t.base, AGENT)], [1, 1]);
  });
});

describe("N65-B-5 and N65-B-6 rows and copies that cannot be read", () => {
  const raw = config({ describe: { enabled: true, maxPerHour: 50 } });
  /** Three described images waiting, oldest first, and a pass whose space or logger a test may replace. */
  async function waiting() {
    const t = setup({ raw });
    for (const i of [1, 2, 3]) { t.clock.t += 1; t.job(t.file(`${i}.jpg`, jpegBuf(10, 10, i)), { sourceMessageId: `telegram:1:m${i}` }); await t.worker.runOnce(); }
    const warnings = [];
    const asked = [];
    const runtime = { requestJson: async (_use, request) => { asked.push(request.failureKey); return { ok: true, body: { choices: [{ message: { content: "Ein Bild." } }] } }; } };
    const pass = (space = t.space) => runDescribePass({ agentId: AGENT, baseDbPath: t.base, space, runtime, config: raw, now: () => t.clock.t, logger: { warn: (line) => warnings.push(line), debug() {} } });
    return { t, warnings, asked, pass, todos: () => listDescribeTodos(t.base, AGENT) };
  }
  /** Store the rows with this id a second time. */
  const twice = (t, id) => t.space.store.withWriteDb(AGENT, async (db) => {
    const rows = (await db.table.query().where(`id = '${id}'`).toArray()).map((row) => ({ ...row, vector: Array.from(row.vector) }));
    await db.table.add(rows);
  });

  it("an image stored twice loses its description, reported once, and the others get theirs", async () => {
    const { t, warnings, pass, todos } = await waiting();
    const [first] = todos();
    await twice(t, first.rowId);
    assert.deepEqual(await pass(), { status: "dropped", rowId: first.rowId, reason: "row_ambiguous" });
    assert.deepEqual([(await pass()).status, (await pass()).status, (await pass()).status], ["described", "described", "idle"]);
    assert.equal(warnings.length, 1);
  });

  it("a row that cannot be read goes behind the others without an attempt and with one warning", async () => {
    const { t, warnings, pass, todos } = await waiting();
    const [first] = todos();
    let broken = (id) => id === first.rowId;
    const space = { ...t.space, store: { ...t.space.store, getRow: async (agent, id) => { if (broken(id)) throw new Error("lance error"); return t.space.store.getRow(agent, id); } } };
    assert.deepEqual(await pass(space), { status: "failed", rowId: first.rowId, reason: "row_read" });
    assert.deepEqual([(await pass(space)).status, (await pass(space)).status], ["described", "described"]);
    for (let i = 0; i < 5; i += 1) assert.equal((await pass(space)).status, "failed");
    assert.deepEqual([todos()[0].attempts, warnings.length], [0, 1]);
    broken = () => false;
    assert.equal((await pass(space)).status, "described");
  });

  it("while the store fails for every image they take turns", async () => {
    const { t, pass, todos } = await waiting();
    const space = { ...t.space, store: { ...t.space.store, getRow: async () => { throw new Error("lance error"); } } };
    const tried = [];
    for (let i = 0; i < 6; i += 1) { t.clock.t += 1; tried.push((await pass(space)).rowId); }
    assert.equal(new Set(tried.slice(0, 3)).size, 3);
    assert.deepEqual(tried.slice(3), tried.slice(0, 3));
    assert.equal(todos().length, 3);
  });

  it("a copy that cannot be read now is tried again; a damaged one is not", async () => {
    const { t, asked, pass, todos } = await waiting();
    const [first] = todos();
    let code = "EMFILE";
    const space = { ...t.space, readBlob: (agent, row) => { if (row.id === first.rowId && code) throw Object.assign(new Error("read"), { code }); return t.space.readBlob(agent, row); } };
    assert.deepEqual(await pass(space), { status: "failed", rowId: first.rowId, reason: "blob_read" });
    assert.deepEqual([asked.length, todos().length, todos().at(-1).rowId, todos().at(-1).attempts], [0, 3, first.rowId, 0]);
    assert.deepEqual([(await pass(space)).status, (await pass(space)).status], ["described", "described"]);
    code = "";
    assert.equal((await pass(space)).status, "described");
    for (const damaged of ["media_blob_hash", "media_blob_path", "media_blob_symlink"]) {
      const other = await waiting();
      const refusing = { ...other.t.space, readBlob: () => { throw Object.assign(new Error("read"), { code: damaged }); } };
      assert.equal((await other.pass(refusing)).reason, "blob_unreadable", damaged);
    }
  });

  it("the embedding job of a medium stored twice ends as known", async () => {
    const t = setup();
    const path = t.file("a.jpg", jpegBuf(10, 10));
    t.job(path);
    await t.worker.runOnce();
    await twice(t, (await t.rows())[0].id);
    t.job(path, { id: "e".repeat(32) });
    await t.worker.runOnce();
    assert.deepEqual([t.worker.counters().duplicate, t.worker.counters().failed, countMediaJobs(t.base, AGENT)], [1, undefined, 0]);
  });

  it("the embedding job survives a file system error while its path is checked", async (ctx) => {
    const t = setup();
    t.job(t.file("a.jpg", jpegBuf(10, 10)));
    const { lstat } = fsPromises;
    const restore = () => { fsPromises.lstat = lstat; syncBuiltinESMExports(); };
    ctx.after(restore);
    fsPromises.lstat = async () => { throw Object.assign(new Error("i/o"), { code: "EIO" }); };
    syncBuiltinESMExports();
    await t.worker.runOnce();
    assert.deepEqual([listMediaJobs(t.base, AGENT)[0]?.attempts, t.worker.counters().rejected], [1, undefined]);
    restore();
    t.clock.t += MEDIA_RETRY_DELAY_MS + 1;
    assert.equal((await t.worker.runOnce()).agents[0].embedded, 1);
  });
});
