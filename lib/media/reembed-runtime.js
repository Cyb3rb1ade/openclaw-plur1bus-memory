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
 * `ready_to_switch`. The source of a migration is the active generation of the room register (`generation-register.js`; without a register
 * the legacy room `_media/<agentId>`). Switching, switching back and discarding (B1-13b) live in `reembed-switch.js`, imported on the first
 * call of one of those actions; they use the session of this module through `kit()`. Blob copies never move: a generation holds tables only.
 */

import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomicSync } from "../atomic-file.js";
import { createMigrationStateStore, withFileAccess } from "../reembedding/state-store.js";
import { createLanceGenerationBackend } from "../reembedding/lance-backend.js";
import { createReembeddingCoordinator } from "../reembedding/coordinator.js";
import { createCopyDriver } from "../reembedding/copy-driver.js";
import { embeddingFingerprintId } from "../reembedding/fingerprint.js";
import { fingerprintForProfile } from "../local-inference/profiles.js";
import { resolveInside } from "../sql-safety.js";
import { safeWarn } from "../safe-logging.js";
import { recordDeletedSincePlan } from "./deleted-since-plan.js";
import { LEGACY_MEDIA_GENERATION, readRegister, resolveTablesRoot, roomKey } from "./generation-register.js";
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
        text = withFileAccess("state_access_failed", () => readFileSync(pathOf(id), "utf8"));
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      const parsed = JSON.parse(text);
      return Array.isArray(parsed?.rows) ? parsed.rows.filter((row) => row && typeof row.tableId === "string" && typeof row.id === "string") : [];
    },
    save(id, rows) {
      const path = pathOf(id);
      withFileAccess("state_access_failed", () => {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileAtomicSync(path, JSON.stringify({ schemaVersion: 1, rows }), { mode: 0o600 });
      });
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
 * @param {() => number} [options.monotonicNow] Monotonic millisecond clock of the copy driver (tests); default is `performance.now`.
 * @param {object} [options.prepareOptions] Extra options of the media preparation (tests).
 * @param {() => Promise<object|null>} [options.lifecycle] Media lifecycle of the space (`lib/media/delete.js`): hard delete, scrub, legacy table removal (B1-13b actions).
 * @param {(agentId: string) => Promise<string|null>|string|null} [options.workspaceDirOf] Workspace of an agent (the audit log of a row delete).
 * @param {() => string} [options.archiveDir] Archive root of the hard delete.
 * @param {() => ({stateDir: string, snapshotsDir?: string}|null)} [options.snapshots] Snapshot location (the `--list-snapshots` hint).
 * @param {(reason: string) => void} [options.seal] Seal of the engine handle (the worker stops writing until the next start); the media space is sealed as well.
 * @param {(input: {record: object, profile: object|null}) => Promise<boolean>} [options.canary] Canary check of the target profile before a switch (without it the check is skipped).
 * @returns {{report: Function, plan: Function, run: Function, pause: Function, status: Function, whenIdle: Function, shutdown: Function}}
 */
export function createMediaReembedRuntime({
  baseDbPath, getSpace, maintenanceGate, pauseWorker = null, currentProfile, profiles, createProvider, logger = null, now = Date.now,
  driverLimits = {}, monotonicNow = undefined, prepareOptions = {}, lifecycle = null, workspaceDirOf = null, archiveDir = null, snapshots = null, seal = null, canary = null,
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
  let sessionWork = Promise.resolve();
  let running = null;
  let runningId = null;
  let launching = false;
  let switchPromise = null;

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

  /**
   * The source a new session reads: the active generation of the register, or without a register the legacy room with the fingerprint of the
   * record (a migration that was planned before the configuration moved on) or of the live profile.
   * @param {object|null} [record] Migration record, when the action belongs to one.
   * @returns {{generation: string, fingerprint: object, activeRoot: string, key: string, fromRegister: boolean}}
   */
  function sourceFor(record = null) {
    const register = readRegister({ baseDbPath });
    if (register.present) {
      const fingerprint = register.active.fingerprint;
      return {
        generation: register.active.generation, fingerprint, fromRegister: true,
        activeRoot: register.active.generation === LEGACY_MEDIA_GENERATION ? roots.activeRoot : resolveTablesRoot(baseDbPath, register.active),
        key: `${register.active.generation}|${embeddingFingerprintId(fingerprint)}`,
      };
    }
    const fingerprint = record?.space === "media" ? record.source.fingerprint : sourceFingerprint();
    return { generation: LEGACY_MEDIA_GENERATION, fingerprint, fromRegister: false, activeRoot: roots.activeRoot, key: `${LEGACY_MEDIA_GENERATION}|${embeddingFingerprintId(fingerprint)}` };
  }

  /** Open and close sessions one after another: two calls that arrive together would each build a driver, and one of them would copy unseen. */
  function inSessionOrder(fn) {
    const result = sessionWork.then(fn);
    // The caller gets the error; the chain only needs to know that this step is over.
    sessionWork = result.then(() => undefined, () => undefined);
    return result;
  }
  const sessionFor = (source) => inSessionOrder(() => openSession(source));
  const shutdownSession = () => inSessionOrder(closeSession);

  /** Components for one source (generation and fingerprint). Rebuilt only when it changes and nothing runs. */
  async function openSession(source) {
    const sourceFingerprint = source.fingerprint;
    const key = source.key;
    if (session && sessionKey === key) return session;
    if (running) throw refusal("reembed_running");
    await closeSession();
    const space = await getSpace();
    const cfg = space.config;
    const media = createMediaReembedding({
      blobsFor: (agentId) => space.blobsFor(agentId),
      ffmpeg: { enabled: cfg.transcode.ffmpeg, path: cfg.transcode.ffmpegPath },
      imageMaxEdgePx: cfg.blob.imageMaxEdgePx,
      limits: Object.fromEntries(["maxFileBytes", "maxAudioSeconds", "maxImagePixels"].filter((name) => cfg.capture[name] !== null && cfg.capture[name] !== undefined).map((name) => [name, cfg.capture[name]])),
      prepareOptions, exclusions: exclusionStore, logger,
    });
    const life = await lifecycle?.();
    const makeBackend = () => createLanceGenerationBackend({
      stateRoot: roots.stateRoot, activeRoot: source.activeRoot, activeGeneration: source.generation, activeFingerprint: sourceFingerprint,
      sourceFilter: media.sourceFilter, withSourceRead: life?.withSourceRead,
    });
    const raw = makeBackend();
    // A row the delta removes from the target stays in the data files until the table is rewritten: the ids go on the list the scrub of the switch reads.
    // One that still stands in the live room was not deleted, only not copyable now: it goes on its own list, a later pass may copy it again.
    const backend = Object.freeze({
      ...raw,
      async deleteTargetRows(generation, tableId, ids) {
        try {
          const liveView = space.store.views().find((view) => view.role === "active");
          const live = new Set(await liveView.withReadDb(String(tableId).split("/")[0], async (db) => (await db.table.query().select(["id"]).toArray()).map((row) => row.id), []));
          recordDeletedSincePlan({ baseDbPath, ids: ids.filter((id) => !live.has(id)), left: ids.filter((id) => live.has(id)) });
        } catch (error) { safeWarn(logger, "media.reembed.delta-removed", error); throw error; }
        return raw.deleteTargetRows(generation, tableId, ids);
      },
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
      limits: { ...MEDIA_REEMBEDDING_DRIVER_LIMITS, ...driverLimits }, ...(typeof monotonicNow === "function" ? { monotonicNow } : {}),
    });
    session = { media, backend, makeBackend, stateStore, coordinator, driver, source };
    sessionKey = key;
    return session;
  }

  async function closeSession() {
    const old = session;
    session = null;
    sessionKey = null;
    if (!old) return;
    try { await old.driver.stop(); } catch (error) { safeWarn(logger, "media.reembed.driver-stop", error); }
    try { await old.coordinator.shutdown(); } catch (error) { safeWarn(logger, "media.reembed.coordinator-shutdown", error); }
    try { await old.backend.close(); } catch (error) { safeWarn(logger, "media.reembed.backend-close", error); }
  }

  function sourceFingerprint() {
    const profile = currentProfile();
    if (!profile) throw refusal("no_media_profile");
    return fingerprintForProfile(profile);
  }

  /** Session of an existing migration: the register's active generation, or its own source fingerprint while nothing was switched. */
  async function sessionOfRecord(id) {
    if (typeof id !== "string" || !ID_RE.test(id)) throw refusal("denied_value");
    const live = session?.stateStore.get(id) ?? null;
    if (live?.space === "media") return { record: live, ...(await sessionFor(sourceFor(live))) };
    // A fresh process: read the record through a store of the roots, without building the whole session.
    const record = createMigrationStateStore({ stateRoot: roots.stateRoot, now, logger }).get(id);
    if (!record || record.space !== "media") throw refusal("migration_not_found");
    return { record, ...(await sessionFor(sourceFor(record))) };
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

  /** A switch happened in this process (sealed) or the register names another generation than the store was built with: the next start applies it. */
  async function pendingRestart() {
    const space = await getSpace();
    if (space.sealed?.() === true) return true;
    const built = space.builtRoom?.() ?? null;
    if (built === null) return false;
    try {
      return roomKey(readRegister({ baseDbPath })) !== built;
    } catch (error) {
      safeWarn(logger, "media.reembed.pending-restart", error, { code: error?.code });
      return true;
    }
  }

  /** Plan a migration of the live room to `targetFingerprint` (a profile of the configuration, or the earlier one of a counter migration). */
  async function planTarget({ id, targetFingerprint, targetGeneration = `generation-${id}`, code = "reembed_planned", reverseOf = null, profileId = null }) {
    if (await pendingRestart()) throw refusal("switch_pending_restart");
    const { media, backend, coordinator, source, stateStore } = await sessionFor(sourceFor());
    if (embeddingFingerprintId(targetFingerprint) === embeddingFingerprintId(source.fingerprint)) throw refusal("same_space");
    // The plan counts what the new migration will try; rows an earlier one excluded are tried again by its run.
    if (!running) media.bind(id);
    let planned;
    try {
      planned = await coordinator.plan({ id, space: "media", targetGeneration, target: { fingerprint: targetFingerprint } });
    } catch (error) {
      if (error?.rejection) throw error;
      safeWarn(logger, "media.reembed.plan", error, { code: error?.code, reason: error?.reason });
      if (error?.code === "EMBEDDER_UNAVAILABLE") throw refusal("target_unavailable");
      if (error?.code === "space_not_supported") throw refusal("runtime_unavailable");
      throw refusal("plan_refused");
    }
    const estimate = await media.estimate({ backend });
    // The estimate stays with the record (numbers only): the card names the target and the bytes in the start dialog also after a reload.
    try {
      const current = stateStore.get(id);
      if (current) {
        await stateStore.update(id, { expectedRevision: current.revision, patch: { receipts: { ...(current.receipts || {}), planEstimate: { ...(typeof profileId === "string" ? { profile: profileId.slice(0, 48) } : {}), files: estimate.files, estimatedMs: estimate.estimatedMs, egressBytes: estimate.egressBytes } } } });
      }
    } catch (error) {
      safeWarn(logger, "media.reembed.plan-estimate", error);
    }
    return {
      ok: true, code, id, token: planned.confirmation.token, expiresAt: planned.confirmation.expiresAt ?? null, ...(reverseOf ? { reverseOf } : {}),
      report: planned.plan.media, estimate,
    };
  }

  /** Start the copy (or the catch-up) of a migration in the background; the worker of its agents is paused until the job ends. */
  async function launch(request) {
    if (running || launching) throw refusal("reembed_running");
    launching = true;
    try {
      return await launchJob(request);
    } finally {
      launching = false;
    }
  }

  async function launchJob({ id, token, reopen }) {
    if (await pendingRestart()) throw refusal("switch_pending_restart");
    const { record, media, driver } = await sessionOfRecord(id);
    media.bind(id);
    const agentIds = record.source.tables.map((table) => table.tableId.split("/")[0]);
    // The worker is paused first and the copy starts inside the pause; `started` resolves once the job runs.
    let resolveStarted;
    let rejectStarted;
    const startedPromise = new Promise((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject; });
    const done = withWorkerPaused(agentIds, async () => {
      try {
        resolveStarted(await (reopen ? driver.catchUp({ id, token }) : driver.start({ id, token })));
      } catch (error) {
        rejectStarted(error);
        return;
      }
      await driver.whenIdle();
    })
      .catch((error) => { rejectStarted(error); safeWarn(logger, "media.reembed.run", error); })
      .finally(() => { if (running === done) { running = null; runningId = null; } });
    running = done;
    runningId = id;
    let started;
    try {
      started = await startedPromise;
    } catch (error) {
      safeWarn(logger, reopen ? "media.reembed.catchup-start" : "media.reembed.start", error);
      await done; // the worker is released and `running` is cleared before the refusal reaches the caller
      throw refusal(/token|confirmation/i.test(String(error?.message)) ? "invalid_token" : (reopen ? "catchup_refused" : "start_refused"));
    }
    return { ok: true, code: reopen ? "reembed_catchup_started" : "reembed_started", id, state: started.state };
  }

  /** The switch actions (B1-13b), imported on the first call of one of them. */
  function switchActions() {
    switchPromise ??= import("./reembed-switch.js").then(({ createMediaReembedSwitch }) => createMediaReembedSwitch(kit())).catch((error) => { switchPromise = null; throw error; });
    return switchPromise;
  }

  /** What `reembed-switch.js` needs of this module. */
  function kit() {
    return {
      baseDbPath, getSpace, maintenanceGate, now, logger, roots, driverLimits, lifecycle, workspaceDirOf, archiveDir, snapshots,
      sourceFor, sessionFor, sessionOfRecord, withWorkerPaused, pendingRestart, profileOfFingerprint, providerFor, exclusionStore, refusal, planFor: planTarget, seal, canary,
      isRunning: () => running !== null || launching,
      shutdownSession,
    };
  }

  return {
    /**
     * Read-only report of what a re-embedding would move and what stays behind. Calls no provider and writes no state.
     * @returns {Promise<{ok: true, code: "reembed_report", report: object, estimate: object}>}
     */
    async report() {
      const { media, backend } = await sessionFor(sourceFor());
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
      return planTarget({ id: `media-${now().toString(36)}`, targetFingerprint: fingerprintForProfile(target), profileId: target.id });
    },

    /**
     * Start the copy of a planned migration in the background and return at once. The worker of the affected agents is paused until the
     * job ends; the maintenance gate is held only for the short freeze at the end.
     * @param {{id: string, token: string}} request
     * @returns {Promise<{ok: true, code: "reembed_started", id: string, state: string}>}
     */
    async run({ id, token } = {}) {
      return launch({ id, token, reopen: false });
    },

    /**
     * Pull writes made after validation into the target without a freeze: `ready_to_switch` goes back to `running` and ends at `ready_to_switch` again.
     * Takes the token of the plan like `run`. The worker is paused for the job.
     * @param {{id: string, token: string}} request
     */
    async catchup({ id, token } = {}) {
      return launch({ id, token, reopen: true });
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
        },
      };
    },

    /** @param {{id: string}} request Cancel an unfinished migration; the target stays until `discard`. */
    async cancel(request = {}) { return (await switchActions()).cancel(request); },
    /** @param {{id: string, token: string}} request Switch a `ready_to_switch` migration; the store is sealed, the new generation applies with the next start. */
    async switch(request = {}) { return (await switchActions()).switchGeneration(request); },
    /** @param {{id: string}} request Numbers of what a switch back would lose. Reads only. */
    async switchbackPreview(request = {}) { return (await switchActions()).switchbackPreview(request); },
    /** @param {{id: string, acknowledgeLostWrites?: boolean}} request Switch back to the previous generation. */
    async switchback(request = {}) { return (await switchActions()).switchback(request); },
    /** @param {{id: string}} request Plan the reverse migration (lossless). */
    async rollback(request = {}) { return (await switchActions()).rollback(request); },
    /** @param {object} request `{id, scope?, token?, deleteStranded?, confirmUniqueRows?, listSnapshots?}`. */
    async discard(request = {}) { return (await switchActions()).discard(request); },
    /** @param {{graceDays?: number, apply?: boolean}} request Remove old cancelled or failed targets (dry run unless `apply`). */
    async cleanup(request = {}) { return (await switchActions()).cleanup(request); },
    /** @param {{id: string, for: string}} request Issue a token (`run`: the plan token again; `discard-previous`: the one-time token). */
    async token(request = {}) { return (await switchActions()).token(request); },
    /** Start of the gateway: finish a switch or a rollback a crash left undecided (only behind `mediaSpace.enabled`, see the service of the adapter). */
    async recover() { return (await switchActions()).recover(); },

    /** @returns {string|null} Id of the migration whose copy job runs now (a pause or a restart leaves none). */
    runningId: () => runningId,

    /** @returns {Promise<void>} Resolves when no copy job runs (the worker is released by then). */
    async whenIdle() { if (running) await running; },

    /** Stop a running job (restart-safe), close the backend and the target providers. */
    async shutdown() {
      if (switchPromise) { try { await (await switchPromise).shutdown?.(); } catch (error) { safeWarn(logger, "media.reembed.switch-shutdown", error); } }
      await shutdownSession();
      for (const provider of providers.values()) {
        try { await provider.shutdown?.(); } catch (error) { safeWarn(logger, "media.reembed.provider-shutdown", error); }
      }
      providers.clear();
    },
  };
}
