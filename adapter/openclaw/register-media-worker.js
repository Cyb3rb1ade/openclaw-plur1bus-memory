/**
 * adapter/openclaw/register-media-worker.js: start and stop of the media worker (spec v2 5.4, package B1-7).
 *
 * The worker (`engine/jobs/media-embed.js`) exists only for a gateway whose plugin config has `mediaSpace.enabled === true` and only in a
 * fully registered gateway. Registration without that flag returns null at once: no import, no timer, no service, no hook. Everything the
 * worker needs is imported dynamically when the gateway starts.
 *
 * Pattern of `register-local-inference.js`: a process-wide owner under `Symbol.for(...)` keeps exactly one worker (one `unref`'ed timer)
 * across a hot reload. A later generation takes the owner over and swaps the dependencies (`rebind`); a generation that stops hands the
 * owner a grace period before it is closed. `gateway_stop` closes it at once, aborting a running request and waiting for the pass.
 *
 * The media embedding identity of the store (768 d, spec 4.2) comes from the media profile of `localInference` and is handed to the
 * engine through the bridge (`capabilities.mediaEmbeddingIdentity`): until the worker started, the store fails closed.
 */

import { join, resolve } from "node:path";

const OWNER = Symbol.for("plur1bus.openclaw.mediaWorkerOwner");
const SERVICE_ID = "plur1bus-media-worker";
const RELOAD_GRACE_MS = 10_000;

/**
 * Bridge between the engine (built first) and the worker (built at the gateway start): holds the media embedding identity.
 * @returns {{resolveIdentity: () => object|null, setIdentity: (identity: object|null) => void}}
 */
export function createMediaWorkerBridge() {
  let identity = null;
  return {
    resolveIdentity: () => identity,
    setIdentity(value) { identity = value ?? null; },
  };
}

/**
 * The media profile of a normalised `localInference` config: the profile of an enabled endpoint with a media block first, else the first
 * profile with a media block (a managed media slot uses one).
 * @param {{embeddingProfiles?: object[], endpoints?: object[]}|null} local Normalised `localInference` config.
 * @param {(config: object, id: string) => object|null} resolveProfile Profile lookup.
 * @returns {object|null} The profile, or null.
 */
export function pickMediaProfile(local, resolveProfile) {
  if (!local) return null;
  for (const endpoint of local.endpoints ?? []) {
    if (endpoint.mediaEmbedding?.enabled !== true) continue;
    const profile = resolveProfile(local, endpoint.mediaEmbedding.profile);
    if (profile?.media) return profile;
  }
  return (local.embeddingProfiles ?? []).find((profile) => profile.media) ?? null;
}

/**
 * Register the media worker of one gateway generation.
 * @param {object} options
 * @param {object} options.api Host plugin api (`registrationMode`, `on`, `registerService`).
 * @param {object} options.cfg Plugin config.
 * @param {object} options.host Host services (`stateDir`, `capabilities`, `logger`).
 * @param {string} options.stateRoot Base database path (the queue lives below it).
 * @param {object|null} options.mediaSpaceHandle The engine's handle (`internals.mediaSpace`); null without `mediaSpace.enabled`.
 * @param {{runtime: () => object|null}|null} [options.localInference] Handle of `registerLocalInference`.
 * @param {ReturnType<typeof createMediaWorkerBridge>} options.bridge Identity bridge shared with the engine.
 * @param {(sessionKey: string) => string} [options.provePrincipal] Proved user of an old session for the reconcile run.
 * @param {object|null} [options.logger]
 * @param {object} [options.workerOptions] Injection points for tests (`setTimer`, `clearTimer`, `now`, `execFile`, `allowFlac`, `readTranscriptEvents`).
 * @param {number} [options.reloadGraceMs]
 * @returns {null|{worker: () => object|null, registerLifecycle: Function, activate: Function, profileState: Function}} Handle, or null while dormant.
 */
export function registerMediaWorker({
  api, cfg = {}, host = {}, stateRoot, mediaSpaceHandle = null, localInference = null, bridge, provePrincipal, logger, workerOptions = {},
  reloadGraceMs = RELOAD_GRACE_MS,
} = {}) {
  if (cfg?.mediaSpace?.enabled !== true || !mediaSpaceHandle) return null;
  if ((api?.registrationMode && api.registrationMode !== "full") || typeof api?.registerService !== "function") return null;
  const root = resolve(stateRoot);
  const token = Symbol(SERVICE_ID);
  /** Codes of the last `build()` for the status (`source`, `mismatch`, `activeMissing`, `registerCode`); never a path or a text. */
  let profileState = null;

  /** Import the worker parts and build the generation's dependencies, identity and provider. */
  async function build() {
    const [{ createMediaEmbeddingProvider }, { mediaEmbeddingIdentity }, { normalizeLocalInferenceConfig }, { resolveProfile }, { resolveActiveMediaProfile }, { readRegister }] = await Promise.all([
      import("../../lib/providers/embedding-media-inference.js"),
      import("../../engine/store/media-db.js"),
      import("../../lib/local-inference/config.js"),
      import("../../lib/local-inference/profiles.js"),
      import("../../lib/media/active-profile.js"),
      import("../../lib/media/generation-register.js"),
    ]);
    let local = null;
    try {
      local = normalizeLocalInferenceConfig(cfg.localInference, { embeddingProvider: cfg.embedding?.provider });
    } catch (error) {
      logger?.warn?.(`plur1bus media worker: local inference config invalid ${error?.message ?? ""}`.trim());
    }
    // The room register decides once a generation was switched (B1-13); without a register file this is `pickMediaProfile` as before.
    let active = { profile: null, identity: null, source: "config", mismatch: false, activeMissing: false };
    let registerCode = null;
    try {
      active = resolveActiveMediaProfile({ local, register: readRegister({ baseDbPath: root }), resolveProfile, pickMediaProfile });
    } catch (error) {
      registerCode = typeof error?.code === "string" ? error.code : "media_register_invalid";
      logger?.warn?.(`plur1bus media worker: ${registerCode}; media rows cannot be written until the register is repaired`);
    }
    const { profile } = active;
    let provider = null;
    if (active.identity) {
      // From the register's fingerprint: the store stays usable when the profile left the configuration.
      bridge?.setIdentity(active.identity);
    } else if (profile) {
      bridge?.setIdentity(mediaEmbeddingIdentity({
        provider: "local-inference", model: profile.model, revision: profile.revision ?? profile.id, backend: profile.backend,
        artifacts: [{ path: "model", sha256: profile.artifactSha256 }], modalities: profile.media.modalities, preprocessing: profile.media.preprocessing,
        dtype: profile.dtype, pooling: profile.pooling, normalization: profile.normalization,
      }));
    } else {
      bridge?.setIdentity(null);
    }
    if (profile) {
      provider = createMediaEmbeddingProvider({ profile, registry: { current: () => localInference?.runtime?.() ?? null }, logger, cls: "background" });
    } else if (active.activeMissing) {
      logger?.warn?.("plur1bus media worker: active_profile_missing; the register names a media profile that the configuration lacks, no media row is written");
    } else if (!registerCode) {
      logger?.warn?.("plur1bus media worker: no embedding profile with a media block; media rows cannot be written");
    }
    profileState = Object.freeze({ source: active.source, activeId: active.profile?.id ?? null, configuredId: active.configuredId ?? null, mismatch: active.mismatch === true, activeMissing: active.activeMissing === true, registerCode });
    const archiveDir = () => {
      const fromHost = typeof host.capabilities?.memoryArchiveDir === "function" ? host.capabilities.memoryArchiveDir() : "";
      return typeof fromHost === "string" && fromHost ? fromHost : join(host.stateDir ?? "", "memory", "_archive");
    };
    return {
      provider,
      deps: {
        getConfig: () => cfg.mediaSpace, getSpace: () => mediaSpaceHandle.space(), getEmbedder: () => provider,
        getRuntime: () => localInference?.runtime?.() ?? null, getLifecycle: () => mediaSpaceHandle.lifecycle(),
        baseDbPath: root, stateDir: host.stateDir ?? "", archiveDir, gate: (operation) => mediaSpaceHandle.assertWritable?.(operation),
        logger, provePrincipal, ...workerOptions,
      },
    };
  }

  function shutDown(owner) {
    if (owner.closing) return owner.closing;
    clearTimeout(owner.timer);
    owner.closing = (async () => {
      try {
        await owner.worker.stop();
        await owner.provider?.shutdown?.();
      } finally {
        if (globalThis[OWNER] === owner) delete globalThis[OWNER];
      }
    })();
    owner.closing.catch(() => logger?.warn?.("plur1bus media worker: shutdown_failed"));
    return owner.closing;
  }

  /**
   * Take or create the process-wide owner; exactly one worker exists per state root, also across a double registration or a reload.
   * @returns {Promise<object>} The owner `{root, token, worker, provider}`.
   */
  async function activate() {
    const owner = globalThis[OWNER];
    if (owner?.root === root && !owner.closing) {
      clearTimeout(owner.timer);
      if (owner.token !== token) {
        const next = await build();
        owner.token = token;
        await owner.provider?.shutdown?.();
        owner.provider = next.provider;
        owner.worker.rebind(next.deps);
        // The previous generation's engine must no longer stop or pause the worker that now serves this one.
        if (owner.handle && owner.handle !== mediaSpaceHandle) owner.handle.bindWorker?.(null);
        owner.handle = mediaSpaceHandle;
        mediaSpaceHandle.bindWorker?.(owner.worker);
      } else {
        mediaSpaceHandle.bindWorker?.(owner.worker);
      }
      // The previous engine's shutdown may have stopped the worker on its way out; start() is a no-op for a running one.
      owner.worker.start();
      return owner;
    }
    if (owner) {
      await shutDown(owner);
      return activate();
    }
    const { createMediaWorker } = await import("../../engine/jobs/media-embed.js");
    const next = await build();
    // A second activation may have won while the modules loaded.
    const raced = globalThis[OWNER];
    if (raced?.root === root && !raced.closing) return activate();
    const worker = createMediaWorker(next.deps);
    const created = { root, token, worker, provider: next.provider, handle: mediaSpaceHandle };
    globalThis[OWNER] = created;
    mediaSpaceHandle.bindWorker?.(worker);
    worker.start();
    return created;
  }

  /** Decides a media switch a crash left undecided (B1-13b); set by the commands registration, which owns the re-embedding runtime. */
  let recoverFn = null;
  const activateService = () => {
    void (async () => {
      // The recovery runs before the worker takes its first job: until a `switching` record is decided the store answers `media_register_unresolved`.
      if (recoverFn) {
        try {
          await recoverFn();
        } catch (error) {
          logger?.warn?.(`plur1bus media worker: recovery_failed ${error?.code ?? ""}`.trim());
        }
      }
      return activate();
    })().catch((error) => logger?.warn?.(`plur1bus media worker: activation_failed ${error?.message ?? ""}`.trim()));
  };

  return {
    /** @returns {object|null} The running worker of this state root, or null. */
    worker: () => (globalThis[OWNER]?.root === root && !globalThis[OWNER].closing ? globalThis[OWNER].worker : null),
    activate,
    /** @param {(() => Promise<unknown>)|null} fn Recovery of an undecided switch, run before the worker starts (gateway start and service start). */
    setRecover(fn) { recoverFn = typeof fn === "function" ? fn : null; },
    /** @returns {{source: string, mismatch: boolean, activeMissing: boolean, registerCode: string|null}|null} Profile choice of the last build. */
    profileState: () => profileState,
    /** Register `gateway_start`, `gateway_stop` and the service that keeps the worker across a reload. */
    registerLifecycle() {
      api.on?.("gateway_start", activateService, { timeoutMs: 5_000 });
      api.on?.("gateway_stop", () => {
        const owner = globalThis[OWNER];
        if (owner?.root === root) return shutDown(owner);
        return undefined;
      }, { timeoutMs: 30_000 });
      api.registerService({
        id: SERVICE_ID,
        start: activateService,
        stop() {
          const owner = globalThis[OWNER];
          if (owner?.token !== token || owner.closing) return undefined;
          if (!api.on) return shutDown(owner);
          // OpenClaw stops generation services before starting replacements: keep the worker for the successor.
          owner.timer = setTimeout(() => {
            if (owner.token === token) void shutDown(owner).catch(() => logger?.warn?.("plur1bus media worker: shutdown_failed"));
          }, reloadGraceMs);
          owner.timer.unref?.();
          return undefined;
        },
      });
    },
  };
}
