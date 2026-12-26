/**
 * Test harness of the media switch tests (B1-13b): a media space on a temp base path with a real Lance backend, copy driver and state store,
 * a fake media provider, the real maintenance gate wired as the write gate of the space, the media lifecycle and a restart helper that builds a
 * new space and runtime on the same base path (a gateway restart).
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { MEDIA_VECTOR_DIM } from "../../engine/store/media-db.js";
import { createMediaSpace } from "../../lib/media/space.js";
import { createMediaLifecycle } from "../../lib/media/delete.js";
import { createMediaReembedRuntime } from "../../lib/media/reembed-runtime.js";
import { mediaIdentityFromFingerprint } from "../../lib/media/reembed.js";
import { fingerprintForProfile, normalizeProfile } from "../../lib/local-inference/profiles.js";
import { createMemoryMaintenanceGate } from "../../lib/memory-maintenance-gate.js";
import { makeTempDir } from "./temp-dir.js";

export const AGENT = "bernd";
export const sha = (n) => n.toString(16).padStart(64, "0");
export const JPEG = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg-${n}`)]);
export const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WAVEfmt "), Buffer.from("wav-body-bytes")]);
export const vec = (seed) => Array.from({ length: MEDIA_VECTOR_DIM }, (_, i) => Math.sin(seed * 3.1 + i * 0.21) / 5);
export const mkProfile = (id, sha256) => normalizeProfile({
  id, model: `gemma-${id}`, backend: "llama-server", dimensions: MEDIA_VECTOR_DIM, artifactSha256: sha256.repeat(64), media: { modalities: ["image", "audio"] },
});
export const OLD = mkProfile("media-old", "a");
export const NEW = mkProfile("media-new", "b");
export const LIMITS = { retryDelayMs: 0, batchRetries: 1, outageWaitMs: 40, outageMaxDelayMs: 5, minDelayMs: 0, localDutyCycle: 1, remoteDutyCycle: 1 };

/**
 * Build one environment. `env.space`, `env.runtime` and `env.life` are replaced by `env.restart()`.
 * @param {{answer?: Function, canary?: Function, driverLimits?: object, profiles?: object[], withWorkerPaused?: Function}} [options]
 */
export async function buildEnv({ answer = () => ({ ok: true }), canary = null, driverLimits = {}, profiles = [OLD, NEW], currentProfile = OLD, monotonicNow = undefined, withWorkerPaused } = {}) {
  const root = makeTempDir("media-switch-");
  const base = join(root, "base");
  const workspace = join(root, "ws");
  const archive = join(root, "archive");
  mkdirSync(base, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const gate = createMemoryMaintenanceGate();
  const calls = [];
  const events = [];
  const sealed = [];
  const provider = {
    async embedMedia(input) {
      calls.push(input);
      const verdict = answer(input);
      return verdict.ok ? { ok: true, vector: vec(100 + calls.length) } : verdict;
    },
    async probeMedia({ modality }) { return answer({ modality, bytes: Buffer.from("probe sample") }); },
    async embedText() { return { ok: true, vector: vec(999) }; },
    async shutdown() {},
  };
  const spaces = [];
  const runtimes = [];
  const env = { root, base, workspace, archive, gate, calls, events, sealed, provider, spaces, runtimes, workspaceCalls: 0, workspaceFailAt: -1, snapshotLocation: null };

  function make() {
    const space = createMediaSpace({
      config: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 10_000_000 } },
      baseDbPath: base, writeGate: (op) => gate.assertWritable(op),
      resolveIdentity: () => mediaIdentityFromFingerprint(fingerprintForProfile(currentProfile)),
    });
    spaces.push(space);
    const life = createMediaLifecycle({ getSpace: async () => space, baseDbPath: base, lockWaitMs: 0, withWorkerPaused });
    const watched = {
      enter: async (input) => { events.push("gate-enter"); return gate.enter(env.gateWaitMs ? { ...input, timeoutMs: env.gateWaitMs } : input); },
      exit: async (input) => { events.push("gate-exit"); return gate.exit(input); },
    };
    const runtime = createMediaReembedRuntime({
      baseDbPath: base, getSpace: async () => space, maintenanceGate: watched,
      pauseWorker: async (agentId, fn) => { events.push(`pause:${agentId}`); try { return await fn(); } finally { events.push(`resume:${agentId}`); } },
      currentProfile: () => currentProfile, profiles: () => profiles, createProvider: () => provider, driverLimits: { ...LIMITS, ...driverLimits }, ...(monotonicNow ? { monotonicNow } : {}),
      lifecycle: async () => env.life, workspaceDirOf: async () => { env.workspaceCalls += 1; return env.workspaceMissing || env.workspaceCalls === env.workspaceFailAt ? null : workspace; }, snapshots: () => env.snapshotLocation ?? null, archiveDir: () => archive,
      seal: (reason) => { sealed.push(reason); }, ...(canary ? { canary } : {}),
    });
    runtimes.push(runtime);
    Object.assign(env, { space, life, runtime });
  }
  make();

  /** Write one medium (a row with its blob copy) into the live room. */
  env.put = (n, bytes = JPEG(n), ext = "jpg", extra = {}) => env.space.writeMedium(AGENT, {
    blob: { bytes, ext },
    row: {
      sourceMessageId: `msg-${n}`, index: 0, mediaSha256: sha(n), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm",
      vector: vec(n), mime: "image/jpeg", fingerprintId: "old-fingerprint", ...extra,
    },
  });
  env.putWav = (n) => env.put(n, WAV, "wav", { modality: "audio", mime: "audio/wav" });
  /** A row without a blob copy of its own state (stays behind as `too_large`). */
  env.putBig = (n) => env.space.writeMedium(AGENT, {
    row: { sourceMessageId: `msg-${n}`, index: 0, mediaSha256: sha(n), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm", vector: vec(n), mime: "image/jpeg", blobState: "too_large", fingerprintId: "old-fingerprint" },
  });
  /** A gateway restart: a new space and runtime on the same base path. */
  env.restart = async () => {
    await env.runtime.shutdown().catch(() => {});
    await env.space.shutdown().catch(() => {});
    make();
  };
  env.plan = async (profile = "media-new") => {
    const planned = await env.runtime.plan({ profile });
    if (!planned.ok) throw new Error(`plan failed: ${JSON.stringify(planned)}`);
    return planned;
  };
  env.run = async (planned) => {
    const started = await env.runtime.run({ id: planned.id, token: planned.token });
    await env.runtime.whenIdle();
    return started;
  };
  /** Plan, run to `ready_to_switch` and return the plan with a fresh token. */
  env.ready = async (profile = "media-new") => {
    const planned = await env.plan(profile);
    await env.run(planned);
    const status = await env.runtime.status({ id: planned.id });
    if (status.migration.state !== "ready_to_switch") throw new Error(`not ready: ${JSON.stringify(status.migration)}`);
    return planned;
  };
  env.runToken = async (id) => (await env.runtime.token({ id, for: "run" })).token;
  env.row = (id, space = env.space) => space.store.getRow(AGENT, id);
  env.cleanup = async () => {
    for (const runtime of runtimes) await runtime.shutdown().catch(() => {});
    for (const space of spaces) await space.shutdown().catch(() => {});
  };
  return env;
}

/**
 * Outcome of an action as the admin layer would answer it: a thrown refusal becomes `{ok: false, ...rejection}`.
 * @param {Promise<object>} promise
 * @returns {Promise<object>}
 */
export async function outcome(promise) {
  try {
    return await promise;
  } catch (error) {
    if (error?.rejection) return { ok: false, ...error.rejection };
    throw error;
  }
}
