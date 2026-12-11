/**
 * lib/media/reembed-runtime.js: the connection of the media re-embedding to the production path (spec v2 chapter 11, package B1-9).
 *
 * `lib/media/reembed.js` supplies the media parts (source filter, report, row embedder); the machine in `lib/reembedding/*` does the
 * copy. This module assembles them for one gateway: a second Lance backend on `_media`, a state store of its own, a coordinator, a copy
 * driver, the media provider of the target profile and the durable list of rows that stay behind. It is loaded only by the dynamic
 * import of `adapter/openclaw/register-commands.js` behind `mediaSpace.enabled`, and only when an administrator asks for
 * `media reembed`. Nothing here starts on its own.
 *
 * What a run does: it copies every movable medium from its blob copy into a new generation of the media space, validates it and stops at
 * `ready_to_switch`. Switching the media store to a generation is NOT part of this module: the media store reads `_media/<agentId>` only,
 * the old space stays active and untouched (rows that stay behind and all blob copies live there), and nothing here changes the configuration.
 * Everything the text switch runtime does (selection in the config file, rollback) is text only; a media record never goes through it.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createMigrationStateStore } from "../reembedding/state-store.js";
import { createLanceGenerationBackend } from "../reembedding/lance-backend.js";
import { createReembeddingCoordinator } from "../reembedding/coordinator.js";
import { createCopyDriver } from "../reembedding/copy-driver.js";
import { embeddingFingerprintId } from "../reembedding/fingerprint.js";
import { fingerprintForProfile } from "../local-inference/profiles.js";
import { resolveInside } from "../sql-safety.js";
import { safeWarn } from "../safe-logging.js";
import { MEDIA_REEMBEDDING_DRIVER_LIMITS, MEDIA_REPORT_ID_LIMIT, createMediaReembedding, resolveMediaReembeddingRoots } from "./reembed.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Directory below the base database path that holds the state of media migrations (an underscore keeps it out of the agent inventory). */
export const MEDIA_REEMBEDDING_STATE_DIRNAME = "_media-reembedding";

/** Error with a closed code the admin layer returns as `{ok: false, code}`. */
function refusal(code) {
  return Object.assign(new Error(code), { rejection: { code } });
}

/**
 * Durable list of the rows that stay behind per migration: `<stateRoot>/exclusions/<migrationId>.json`, written atomically (mode 0600).
 * @param {string} stateRoot State root of the media migrations.
 * @returns {{load: Function, save: Function}}
 */
export function createExclusionStore(stateRoot) {
  const pathOf = (id) => {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new TypeError("invalid migration id");
    return resolveInside(stateRoot, "exclusions", `${id}.json`);
  };
  return {
    /** @returns {Array<{tableId: string, id: string, reason: string}>} Empty when nothing was saved yet. */
    load(id) {
      let text;
      try {
        text = readFileSync(pathOf(id), "utf8");
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      const parsed = JSON.parse(text);
      return Array.isArray(parsed?.rows) ? parsed.rows.filter((row) => row && typeof row.tableId === "string" && typeof row.id === "string") : [];
    },
    save(id, rows) {
      const path = pathOf(id);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ schemaVersion: 1, rows }), { mode: 0o600 });
      renameSync(temp, path);
    },
  };
}

/**
 * Create the media re-embedding runtime of one gateway.
 * @param {object} options
 * @param {string} options.baseDbPath Base database path (`_media` lies below it).
 * @param {() => Promise<object>} options.getSpace The media space of the engine (`internals.mediaSpace.space()`).
 * @param {{enter: Function, exit: Function}} options.maintenanceGate The engine's maintenance gate (writers wait while a copy freezes).
 * @param {(agentId: string, fn: () => Promise<unknown>) => Promise<unknown>} [options.pauseWorker] Pause of the media worker for one agent while `fn` runs.
 * @param {() => object|null} options.currentProfile Media profile of the live space (the source), or null.
 * @param {() => object[]} options.profiles Embedding profiles with a media block (the possible targets).
 * @param {(profile: object) => object} options.createProvider Media embedding provider of a profile (`embedMedia`, `embedText`, `shutdown`).
 * @param {object|null} [options.logger]
 * @param {Function} [options.now]
 * @param {object} [options.driverLimits] Overrides of the driver limits (tests).
 * @param {object} [options.prepareOptions] Extra options of the media preparation (tests).
 * @returns {{report: Function, plan: Function, run: Function, pause: Function, status: Function, whenIdle: Function, shutdown: Function}}
 */
export function createMediaReembedRuntime({
  baseDbPath, getSpace, maintenanceGate, pauseWorker = null, currentProfile, profiles, createProvider, logger = null, now = Date.now,
  driverLimits = {}, prepareOptions = {},
} = {}) {
  for (const [name, value] of Object.entries({ getSpace, currentProfile, profiles, createProvider })) {
    if (typeof value !== "function") throw new TypeError(`media re-embedding needs ${name}`);
  }
  if (!maintenanceGate || typeof maintenanceGate.enter !== "function") throw new TypeError("media re-embedding needs the maintenance gate");
  const roots = resolveMediaReembeddingRoots({ baseDbPath, stateRoot: resolveInside(baseDbPath, MEDIA_REEMBEDDING_STATE_DIRNAME) });
  const exclusionStore = createExclusionStore(roots.stateRoot);
  const providers = new Map();
  let session = null;
  let sessionKey = null;
  let running = null;

  function profileOfFingerprint(fingerprint) {
    const wanted = embeddingFingerprintId(fingerprint);
    return profiles().find((profile) => embeddingFingerprintId(fingerprintForProfile(profile)) === wanted) ?? null;
  }

  async function providerFor(fingerprint) {
    const profile = profileOfFingerprint(fingerprint);
    if (!profile) throw Object.assign(new Error("media target profile is unknown"), { code: "EMBEDDER_UNAVAILABLE", reason: "unknown-profile" });
    const key = embeddingFingerprintId(fingerprint);
    if (!providers.has(key)) providers.set(key, createProvider(profile));
    return providers.get(key);
  }

  /** Components for one source fingerprint (the identity the live store was written with). Rebuilt only when it changes and nothing runs. */
  async function sessionFor(sourceFingerprint) {
    const key = embeddingFingerprintId(sourceFingerprint);
    if (session && sessionKey === key) return session;
    if (running) throw refusal("reembed_running");
    await shutdownSession();
    const space = await getSpace();
    const cfg = space.config;
    const media = createMediaReembedding({
      blobsFor: (agentId) => space.blobsFor(agentId),
      ffmpeg: { enabled: cfg.transcode.ffmpeg, path: cfg.transcode.ffmpegPath },
      imageMaxEdgePx: cfg.blob.imageMaxEdgePx,
      limits: Object.fromEntries(["maxFileBytes", "maxAudioSeconds", "maxImagePixels"].filter((name) => cfg.capture[name] !== null && cfg.capture[name] !== undefined).map((name) => [name, cfg.capture[name]])),
      prepareOptions, exclusions: exclusionStore, logger,
    });
    const backend = createLanceGenerationBackend({
      stateRoot: roots.stateRoot, activeRoot: roots.activeRoot, activeGeneration: "generation-active", activeFingerprint: sourceFingerprint,
      sourceFilter: media.sourceFilter,
    });
    const stateStore = createMigrationStateStore({ stateRoot: roots.stateRoot, now, logger });
    const coordinator = createReembeddingCoordinator({
      stateStore, backend,
      createTargetProvider: ({ fingerprint }) => providerFor(fingerprint),
      rowEmbedders: { media: media.rowEmbedder },
      plannerDependencies: {
        statDisk: async () => ({ freeBytes: Number.MAX_SAFE_INTEGER }),
        probeTargetProvider: async ({ target }) => media.probeTargetProvider(await providerFor(target.fingerprint))(),
        mediaSpace: media.mediaSpace,
      },
      runValidationProbes: media.runValidationProbes,
    });
    const driver = createCopyDriver({
      coordinator, stateStore, backend, maintenanceGate, runValidationProbes: media.runValidationProbes, logger,
      limits: { ...MEDIA_REEMBEDDING_DRIVER_LIMITS, ...driverLimits },
    });
    session = { media, backend, stateStore, coordinator, driver };
    sessionKey = key;
    return session;
  }

  async function shutdownSession() {
    const old = session;
    session = null;
    sessionKey = null;
    if (!old) return;
    try { await old.driver.stop(); } catch (error) { safeWarn(logger, "media.reembed.driver-stop", error); }
    try { await old.coordinator.shutdown(); } catch (error) { safeWarn(logger, "media.reembed.coordinator-shutdown", error); }
  }

  function sourceFingerprint() {
    const profile = currentProfile();
    if (!profile) throw refusal("no_media_profile");
    return fingerprintForProfile(profile);
  }

  /** Session of an existing migration: its own source fingerprint, so a configuration that moved on does not matter. */
  async function sessionOfRecord(id) {
    if (typeof id !== "string" || !ID_RE.test(id)) throw refusal("denied_value");
    const live = session?.stateStore.get(id) ?? null;
    if (live?.space === "media") return { record: live, ...(await sessionFor(live.source.fingerprint)) };
    // A fresh process: read the record through a store of the roots, without building the whole session.
    const record = createMigrationStateStore({ stateRoot: roots.stateRoot, now, logger }).get(id);
    if (!record || record.space !== "media") throw refusal("migration_not_found");
    return { record, ...(await sessionFor(record.source.fingerprint)) };
  }

  /** Embedding failures of a migration in the shape of the report. */
  function embedFailures(id) {
    const rows = exclusionStore.load(id);
    return {
      count: rows.length,
      ids: rows.map((row) => `${row.tableId.split("/")[0]}:${row.id}`).sort().slice(0, MEDIA_REPORT_ID_LIMIT),
      reasons: Object.fromEntries(rows.slice(0, MEDIA_REPORT_ID_LIMIT).map((row) => [`${row.tableId.split("/")[0]}:${row.id}`, row.reason])),
      truncated: rows.length > MEDIA_REPORT_ID_LIMIT,
    };
  }

  async function withWorkerPaused(agentIds, fn) {
    const unique = [...new Set(agentIds)];
    const nest = (index) => (index >= unique.length || typeof pauseWorker !== "function" ? fn() : pauseWorker(unique[index], () => nest(index + 1)));
    return nest(0);
  }

  return {
    /**
     * Read-only report of what a re-embedding would move and what stays behind. Calls no provider and writes no state.
     * @returns {Promise<{ok: true, code: "reembed_report", report: object, estimate: object}>}
     */
    async report() {
      const { media, backend } = await sessionFor(sourceFingerprint());
      // No migration is meant here: the exclusions of an earlier one do not count (a running one keeps its own).
      if (!running) media.bind(null);
      const [inventory] = await backend.inventoryActiveGeneration();
      return { ok: true, code: "reembed_report", report: media.report({ tables: inventory.tables }), estimate: await media.estimate({ backend }) };
    },

    /**
     * Plan a migration to the media profile `profile`: probes the target provider (the egress acknowledgement of its endpoint applies) and
     * writes a planned record. Nothing is copied.
     * @param {{profile: string}} request
     * @returns {Promise<object>} `{ok, code: "reembed_planned", id, token, expiresAt, report, estimate}`.
     */
    async plan({ profile } = {}) {
      const target = profiles().find((candidate) => candidate.id === profile);
      if (!target) throw refusal("profile_unknown");
      const targetFingerprint = fingerprintForProfile(target);
      const { media, backend, coordinator } = await sessionFor(sourceFingerprint());
      if (embeddingFingerprintId(targetFingerprint) === sessionKey) throw refusal("same_space");
      const id = `media-${now().toString(36)}`;
      // The plan counts what the new migration will try; rows an earlier one excluded are tried again by its run.
      if (!running) media.bind(id);
      let planned;
      try {
        planned = await coordinator.plan({ id, space: "media", targetGeneration: `generation-${id}`, target: { fingerprint: targetFingerprint } });
      } catch (error) {
        if (error?.rejection) throw error;
        safeWarn(logger, "media.reembed.plan", error, { code: error?.code, reason: error?.reason });
        if (error?.code === "EMBEDDER_UNAVAILABLE") throw refusal("target_unavailable");
        if (error?.code === "space_not_supported") throw refusal("runtime_unavailable");
        throw refusal("plan_refused");
      }
      return {
        ok: true, code: "reembed_planned", id, token: planned.confirmation.token, expiresAt: planned.confirmation.expiresAt ?? null,
        report: planned.plan.media, estimate: await media.estimate({ backend }),
      };
    },

    /**
     * Start the copy of a planned migration in the background and return at once. The worker of the affected agents is paused until the
     * job ends; the maintenance gate is held only for the short freeze at the end.
     * @param {{id: string, token: string}} request
     * @returns {Promise<{ok: true, code: "reembed_started", id: string, state: string}>}
     */
    async run({ id, token } = {}) {
      if (running) throw refusal("reembed_running");
      const { record, media, driver } = await sessionOfRecord(id);
      media.bind(id);
      const agentIds = record.source.tables.map((table) => table.tableId.split("/")[0]);
      // The worker is paused first and the copy starts inside the pause; `started` resolves once the job runs.
      let resolveStarted;
      let rejectStarted;
      const startedPromise = new Promise((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject; });
      const done = withWorkerPaused(agentIds, async () => {
        try {
          resolveStarted(await driver.start({ id, token }));
        } catch (error) {
          rejectStarted(error);
          return;
        }
        await driver.whenIdle();
      })
        .catch((error) => { rejectStarted(error); safeWarn(logger, "media.reembed.run", error); })
        .finally(() => { if (running === done) running = null; });
      running = done;
      let started;
      try {
        started = await startedPromise;
      } catch (error) {
        safeWarn(logger, "media.reembed.start", error);
        await done; // the worker is released and `running` is cleared before the refusal reaches the caller
        throw refusal(/token|confirmation/i.test(String(error?.message)) ? "invalid_token" : "start_refused");
      }
      return { ok: true, code: "reembed_started", id, state: started.state };
    },

    /** Pause the running copy at the next batch boundary; `run` continues it. */
    async pause({ id } = {}) {
      const { driver } = await sessionOfRecord(id);
      const record = await driver.pause({ id });
      return { ok: true, code: "reembed_paused", id, state: record?.state ?? null };
    },

    /**
     * State of a migration (the latest media migration without `id`): record state, progress, the plan's report and the rows that
     * failed for good while embedding. Reads only.
     * @param {{id?: string}} request
     */
    async status({ id } = {}) {
      let target = id;
      if (target === undefined) {
        const list = createMigrationStateStore({ stateRoot: roots.stateRoot, now, logger }).list().filter((record) => record.space === "media");
        if (!list.length) return { ok: true, code: "reembed_status", migration: null };
        target = list[list.length - 1].id;
      }
      const { record, driver } = await sessionOfRecord(target);
      const view = driver.status(target);
      return {
        ok: true, code: "reembed_status",
        migration: {
          id: record.id, state: record.state, active: view?.active === true, progress: view?.progress ?? null, error: record.error ?? null,
          plan: record.receipts?.media ?? null, embedFailed: embedFailures(target), validation: record.receipts?.validation ?? null,
          ...(record.state === "ready_to_switch"
            ? { note: "copied and validated; the media store is not switched to the generation (not built): the old space stays active and unchanged" }
            : {}),
        },
      };
    },

    /** @returns {Promise<void>} Resolves when no copy job runs (the worker is released by then). */
    async whenIdle() { if (running) await running; },

    /** Stop a running job (restart-safe), close the backend and the target providers. */
    async shutdown() {
      await shutdownSession();
      for (const provider of providers.values()) {
        try { await provider.shutdown?.(); } catch (error) { safeWarn(logger, "media.reembed.provider-shutdown", error); }
      }
      providers.clear();
    },
  };
}
