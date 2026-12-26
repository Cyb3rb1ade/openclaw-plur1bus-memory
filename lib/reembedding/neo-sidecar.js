/**
 * Neo candidate vectors for a re-embedding generation (7.27.0).
 *
 * The Lance copy does not touch the Neo stores: their candidate vectors live in a file
 * sidecar per workspace (`vectors.<n>.f32` + `vector-index.json`) in the old embedding space.
 * This module re-embeds them as a resumable background job into a private sidecar directory
 * inside the target generation (`generations/<id>/neo/<workspace>/`). The source is the
 * candidate index (the newest revision per id, statement text): never `rebuildCandidateIndex`.
 * Behavior cards and turn-journal entries are re-embedded from their journal text (`statement`,
 * else `content`, the field the embedding drain used). An entry without text is reported per
 * workspace (`missing`, `missingIds`), never invented. Only ids that have a vector today are embedded.
 *
 * Switching needs the sidecar to be complete or explicitly skipped (`prepareSwitch`, called by
 * the switch runtime inside the maintenance gate for migrations of the copy driver):
 *  - complete: the remaining ids are embedded under the gate (bounded), then every workspace
 *    adopts the new sidecar and gets the new space marker;
 *  - skipped: the workspace sidecars get the source space marker, so the new space never sees
 *    them (lexical recall until a re-embedding runs).
 * `revertSwitch` restores the previous sidecar when the switch does not stand.
 *
 * Nothing here runs without an explicit start()/skip(); without a Neo store with vectors the
 * switch needs nothing.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { createNeoStore, listNeoWorkspaceKeys, readNeoVectorIdsFromDir, appendNeoVectorsToDir } from "../neo-arch.js";
import { setNeoVectorSpace } from "../neo-vector-space.js";
import { redactError, safeDebug, safeWarn } from "../safe-logging.js";
import { verifyMigrationConfirmationBinding } from "./confirmation.js";

const SCHEMA_VERSION = 1;
const STATE_FILE = "state.json";
const DEFAULTS = Object.freeze({
  localBatchSize: 8,
  remoteBatchSize: 64,
  localDutyCycle: 0.5,
  remoteDutyCycle: 1,
  minDelayMs: 0,
  batchRetries: 2,
  retryDelayMs: 1000,
  // Largest remainder embedded while the maintenance gate is held.
  freezeMaxIds: 200,
  // Hard cap for that remainder, counted from the moment the switch took the gate (the copy driver uses the same value).
  freezeMaxMs: 5 * 60 * 1000,
});
const MISSING_SAMPLE = 20;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function safeName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error("invalid Neo workspace name");
  return name;
}

const STARTABLE = new Set(["planned", "confirmed", "running", "validating", "ready_to_switch"]);

function coded(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

function normalizeLimits(input = {}) {
  const limits = { ...DEFAULTS, ...input };
  for (const name of ["localBatchSize", "remoteBatchSize", "freezeMaxIds", "freezeMaxMs", "batchRetries"]) {
    if (!Number.isSafeInteger(limits[name]) || limits[name] < 0 || (name !== "batchRetries" && limits[name] < 1)) {
      throw new Error(`invalid neo sidecar limit: ${name}`);
    }
  }
  for (const name of ["localDutyCycle", "remoteDutyCycle"]) {
    if (!(limits[name] > 0 && limits[name] <= 1)) throw new Error(`invalid neo sidecar limit: ${name}`);
  }
  return Object.freeze(limits);
}

function writeJsonAtomic(path, value) {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

function readJson(path, logger = null) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch (error) {
    if (error?.code !== "ENOENT") safeWarn(logger, "reembedding neo sidecar state read", error);
    return null;
  }
  try { return JSON.parse(text); } catch (error) {
    safeWarn(logger, "reembedding neo sidecar state parse", error);
    return null;
  }
}

async function embedTexts(provider, texts) {
  if (typeof provider.embedBatch === "function") return provider.embedBatch(texts, 3, { purpose: "reembedding" });
  return Promise.all(texts.map((text) => (typeof provider.embedPassage === "function"
    ? provider.embedPassage(text, { purpose: "reembedding" })
    : provider.embed(text, { purpose: "reembedding" }))));
}

function validVector(vector, dimensions) {
  const values = Array.isArray(vector) ? vector : (ArrayBuffer.isView(vector) ? Array.from(vector) : null);
  if (!values || values.length !== dimensions || values.some((value) => !Number.isFinite(value))) return null;
  return values;
}

/**
 * Create the Neo sidecar re-embedding job and switch hooks.
 * @param {object} deps
 * @param {string} deps.neoRoot Neo state root (`<baseDbPath>/_neo`).
 * @param {object} deps.stateStore Migration state store (read only).
 * @param {(generation: string) => string|null} deps.generationPath Directory of an existing generation.
 * @param {(record: object) => Promise<object>} deps.getProvider Target embedding provider for a record.
 */
export function createNeoSidecar({
  neoRoot,
  stateStore,
  generationPath,
  getProvider,
  openStore = (name, options) => createNeoStore(neoRoot, name, options),
  listWorkspaces = (options) => listNeoWorkspaceKeys(neoRoot, options),
  now = Date.now,
  monotonicNow = () => performance.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  limits: rawLimits,
  logger = null,
} = {}) {
  if (typeof neoRoot !== "string" || !neoRoot) throw new Error("neo root is required");
  if (!stateStore || typeof stateStore.get !== "function") throw new Error("reembedding state store is required");
  if (typeof generationPath !== "function") throw new Error("generation path resolver is required");
  if (typeof getProvider !== "function") throw new Error("target provider resolver is required");
  const limits = normalizeLimits(rawLimits);

  let job = null;
  let activeId = null;
  let pauseRequested = false;
  const live = new Map(); // migration id -> { rowsPerSec, startedMono }

  const rootOf = (record) => {
    const root = generationPath(record.target.generation);
    if (!root) throw coded("neo_sidecar_target_missing", "the target generation does not exist yet; start the copy first");
    return root;
  };
  // `root` comes from the backend (a validated generation directory); names are checked here.
  const neoDir = (root) => join(root, "neo");
  const stateFile = (root) => join(neoDir(root), STATE_FILE);
  const sidecarDir = (root, name) => join(neoDir(root), safeName(name));
  const backupDir = (root, name) => join(root, "neo-backup", safeName(name));

  const readState = (record) => {
    const root = generationPath(record.target.generation);
    if (!root) return null;
    const state = readJson(stateFile(root), logger);
    if (state && state.schemaVersion === SCHEMA_VERSION && state.migrationId === record.id) return state;
    // A damaged ownership record cannot prove that the backup is disposable.
    if (existsSync(join(root, "neo-backup"))) return { adopted: true, state: "unknown", revertIncomplete: true };
    return null;
  };
  const writeState = (record, state) => {
    const root = rootOf(record);
    mkdirSync(neoDir(root), { recursive: true, mode: 0o700 });
    writeJsonAtomic(stateFile(root), { ...state, schemaVersion: SCHEMA_VERSION, migrationId: record.id, updatedAt: now() });
  };

  /** Read-only inventory: per workspace the ids that have a vector today (candidates, behavior cards, turns) with their source texts; ids without one are listed in `missing`. */
  const scan = ({ strict = false } = {}) => {
    const workspaces = [];
    for (const name of listWorkspaces({ strict })) {
      let store;
      try { store = openStore(name, { readOnly: true }); } catch (error) {
        if (strict) throw error;
        safeWarn(logger, "reembedding neo sidecar workspace skipped", error, { workspace: name });
        continue;
      }
      if (strict && typeof store.vectorIds !== "function") throw new Error("missing Neo vector inventory");
      const liveIds = typeof store.vectorIds === "function" ? store.vectorIds({ strict }) : new Set();
      if (liveIds.size === 0) continue;
      const missing = [];
      const index = store.readCandidateIndex();
      const items = [];
      const known = new Set();
      let stale = 0;
      if (index?.exists) {
        for (const [id, entry] of index.entries) {
          if (!liveIds.has(id)) continue;
          known.add(id);
          if (entry.stale === true || entry.hardDeleted === true) { stale++; continue; }
          const text = typeof entry.statement === "string" ? entry.statement.trim() : "";
          if (text) items.push({ id, text, kind: "candidate" });
          else missing.push(id);
        }
      }
      // Behavior cards and turns: the journals hold the text the vector was made from. Anything else is reported.
      const rest = [...liveIds].filter((id) => !known.has(id));
      const sources = rest.length > 0 && typeof store.readVectorSourceTexts === "function" ? store.readVectorSourceTexts(rest) : new Map();
      const counts = { candidate: items.length, behavior: 0, turn: 0 };
      for (const id of rest) {
        const source = sources.get(id);
        if (source?.text) { items.push({ id, text: source.text, kind: source.kind }); counts[source.kind]++; } else missing.push(id);
      }
      items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      workspaces.push({ name, store, liveVectors: liveIds.size, items, counts, stale, missing });
    }
    return workspaces;
  };

  const pendingItems = (workspace, dir) => {
    const hashes = new Map(workspace.items.map(({ id, text }) => [id, createHash("sha256").update(text).digest("hex")]));
    const done = readNeoVectorIdsFromDir(dir, hashes);
    return { hashes, todo: workspace.items.filter(item => !done.has(item.id)) };
  };

  /**
   * Run one provider step of the switch catch-up within what is left of the gate time. The step cannot be cancelled:
   * past the cap its result is dropped. Without a deadline (background job) it simply runs.
   */
  const withinGateTime = async (deadline, work) => {
    if (deadline === null) return work();
    const timeoutError = () => Object.assign(
      coded("reembedding_catchup_timeout", `the Neo catch-up exceeded the freeze limit of ${limits.freezeMaxMs} ms; the migration stays ready_to_switch, switch again`),
      { retryable: true },
    );
    const remaining = deadline - monotonicNow();
    if (remaining <= 0) throw timeoutError();
    const task = Promise.resolve().then(work);
    let timer = null;
    const cap = new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), remaining); });
    try {
      return await Promise.race([task, cap]);
    } finally {
      clearTimeout(timer);
      task.catch((error) => safeDebug(logger, "reembedding neo catch-up step ended", error));
    }
  };

  /** Embed the open ids of one workspace. `gateDeadline` (switch only) bounds the work and drops the duty-cycle pauses. */
  const embedMissing = async (record, provider, workspace, dir, { hashes, todo }, { signal = null, gateDeadline = null } = {}) => {
    rootOf(record); // a discarded generation must not be re-created by a late batch
    const dimensions = record.target.fingerprint.dimensions;
    const local = record.target.fingerprint.provider === "local-transformers";
    const batchSize = local ? limits.localBatchSize : limits.remoteBatchSize;
    const duty = local ? limits.localDutyCycle : limits.remoteDutyCycle;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let written = 0;
    for (let at = 0; at < todo.length; at += batchSize) {
      signal?.();
      const batch = todo.slice(at, at + batchSize);
      const started = monotonicNow();
      let vectors = null;
      for (let attempt = 0; ; attempt++) {
        try {
          vectors = await withinGateTime(gateDeadline, () => embedTexts(provider, batch.map((item) => item.text)));
          break;
        } catch (error) {
          if (error?.code === "reembedding_catchup_timeout") throw error;
          if (attempt >= limits.batchRetries) throw coded("provider_error", `target embedding failed: ${redactError(error).message}`);
          await withinGateTime(gateDeadline, () => sleep(limits.retryDelayMs));
        }
      }
      if (!Array.isArray(vectors) || vectors.length !== batch.length) throw coded("provider_error", "target embedding batch result mismatch");
      const entries = batch.map((item, position) => {
        const vector = validVector(vectors[position], dimensions);
        if (!vector) throw coded("neo_dimension_mismatch", `target vector for ${item.id} does not have ${dimensions} dimensions`);
        return { id: item.id, vector, sourceHash: hashes.get(item.id) };
      });
      appendNeoVectorsToDir(dir, entries);
      written += entries.length;
      workspace.onBatch?.(entries.length);
      // Writers are blocked behind the gate anyway: no pause there.
      if (gateDeadline === null && (duty < 1 || limits.minDelayMs > 0)) {
        const spent = monotonicNow() - started;
        await sleep(Math.max(limits.minDelayMs, Math.round(spent * (1 / duty - 1))));
      }
    }
    return written;
  };

  const runJobBody = async (record, token) => {
    const root = rootOf(record);
    const provider = await getProvider(record);
    const startedMono = monotonicNow();
    const progress = { rowsPerSec: 0, startedMono };
    live.set(record.id, progress);
    const workspaces = scan();
    const state = {
      state: "running",
      error: null,
      workspaces: Object.fromEntries(workspaces.map((w) => [w.name, {
        total: w.items.length, done: 0, vectors: w.liveVectors, ...w.counts, stale: w.stale,
        missing: w.missing.length, missingIds: w.missing.slice(0, MISSING_SAMPLE),
      }])),
      rowsTotal: workspaces.reduce((sum, w) => sum + w.items.length, 0),
      rowsDone: 0,
      startedAt: readState(record)?.startedAt ?? now(),
      adopted: false,
      skippedAt: null,
    };
    for (const w of workspaces) {
      w.pending = pendingItems(w, sidecarDir(root, w.name));
      state.workspaces[w.name].done = w.items.length - w.pending.todo.length;
    }
    state.rowsDone = Object.values(state.workspaces).reduce((sum, w) => sum + Math.min(w.done, w.total), 0);
    writeState(record, state);
    // Rows a former run finished took none of this run's time.
    const rowsBefore = state.rowsDone;
    let batchesSinceWrite = 0;
    try {
      for (const w of workspaces) {
        const entry = state.workspaces[w.name];
        w.onBatch = (count) => {
          entry.done += count;
          state.rowsDone += count;
          const seconds = Math.max((monotonicNow() - startedMono) / 1000, 0.001);
          progress.rowsPerSec = Math.round(((state.rowsDone - rowsBefore) / seconds) * 10) / 10;
          if (++batchesSinceWrite >= 1) { batchesSinceWrite = 0; writeState(record, state); }
        };
        await embedMissing(record, provider, w, sidecarDir(root, w.name), w.pending, { signal: () => {
          if (pauseRequested) throw coded("neo_sidecar_paused", "paused");
        } });
      }
      writeState(record, { ...state, state: "complete", finishedAt: now() });
    } catch (error) {
      if (error?.code === "neo_sidecar_paused") {
        writeState(record, { ...state, state: "paused" });
        return;
      }
      writeState(record, { ...state, state: "failed", error: { code: error?.code || "neo_sidecar_failed", message: redactError(error).message.slice(0, 300) } });
      safeWarn(logger, "reembedding neo sidecar failed", error);
    } finally {
      live.delete(record.id);
    }
  };

  /** Never rejects: a failure before the body's own try block is recorded and logged. */
  const runJob = async (record, token) => {
    try {
      await runJobBody(record, token);
    } catch (error) {
      live.delete(record.id);
      safeWarn(logger, "reembedding neo sidecar failed to run", error);
      try {
        writeState(record, { state: "failed", error: { code: error?.code || "neo_sidecar_failed", message: redactError(error).message.slice(0, 300) }, finishedAt: now() });
      } catch (writeError) {
        safeWarn(logger, "reembedding neo sidecar could not record its failure", writeError);
      }
    }
  };

  const start = async ({ id, token } = {}) => {
    const record = stateStore.get(id);
    if (!record) throw coded("migration_not_found", "reembedding migration not found");
    if (!STARTABLE.has(record.state)) throw coded("neo_sidecar_state", `the Neo re-embedding needs an unfinished migration; found ${record.state}`);
    if (!verifyMigrationConfirmationBinding(token, record.confirmation)) throw coded("invalid_token", "invalid or expired reembedding confirmation");
    if (job) throw coded("neo_sidecar_busy", "a Neo re-embedding is already running");
    rootOf(record);
    const current = readState(record);
    if (current?.state === "skipped") throw coded("neo_sidecar_skipped", "the Neo vectors were skipped for this migration");
    if (current?.adopted === true) throw coded("neo_sidecar_adopted", "the Neo sidecar is already in use");
    pauseRequested = false;
    activeId = id;
    job = runJob(record, token).finally(() => { job = null; activeId = null; });
    return Object.freeze({ id, state: "running" });
  };

  const pause = async ({ id } = {}) => {
    if (job && activeId === id) pauseRequested = true;
    return status(id);
  };

  /** Explicitly do without the Neo vectors for this migration (Neo falls back to lexical recall in the new space). */
  const skip = async ({ id } = {}) => {
    const record = stateStore.get(id);
    if (!record) throw coded("migration_not_found", "reembedding migration not found");
    if (!STARTABLE.has(record.state)) throw coded("neo_sidecar_state", `cannot skip in state ${record.state}`);
    if (job && activeId === id) throw coded("neo_sidecar_busy", "pause the running Neo re-embedding first");
    const current = readState(record);
    if (current?.adopted === true) throw coded("neo_sidecar_adopted", "the Neo sidecar is already in use");
    writeState(record, { ...(current || { workspaces: {}, rowsTotal: 0, rowsDone: 0 }), state: "skipped", skippedAt: now(), error: null });
    return status(id);
  };

  const status = (id) => {
    const record = stateStore.get(id);
    if (!record) return null;
    const state = readState(record);
    const progress = live.get(id);
    const rowsTotal = state?.rowsTotal ?? 0;
    const rowsDone = state?.rowsDone ?? 0;
    const rowsPerSec = progress?.rowsPerSec ?? 0;
    return {
      id,
      state: state?.state ?? "pending",
      active: Boolean(job && activeId === id),
      error: state?.error ?? null,
      rowsDone,
      rowsTotal,
      percent: rowsTotal > 0 ? Math.min(100, Math.round((rowsDone / rowsTotal) * 1000) / 10) : (state?.state === "complete" ? 100 : 0),
      rowsPerSec,
      etaMs: rowsPerSec > 0 && rowsTotal > rowsDone ? Math.round(((rowsTotal - rowsDone) / rowsPerSec) * 1000) : null,
      workspaces: state?.workspaces ?? {},
      adopted: state?.adopted === true,
      unmigratedVectors: state?.unmigratedVectors ?? {},
      revertIncomplete: state?.revertIncomplete === true,
    };
  };

  function switchInventory() {
    try { return scan({ strict: true }); }
    catch (error) {
      throw Object.assign(coded("neo_inventory_incomplete", "the Neo vector inventory could not be read"), { cause: error, retryable: true });
    }
  }

  /**
   * Switch hook (inside the maintenance gate). Migrations of the old, non-driver flow are ignored.
   * @param {object} record Migration record.
   * @param {{gateHeldMs?: number}} [options] How long the switch already holds the gate; it counts against `freezeMaxMs`.
   * @returns {Promise<{required: boolean, mode?: string}>}
   */
  const prepareSwitch = async (record, { gateHeldMs = 0 } = {}) => {
    const gateDeadline = monotonicNow() + limits.freezeMaxMs - gateHeldMs;
    if (!record?.receipts?.copy) return { required: false, mode: "legacy" };
    // An unfinished restore is retried first: what stopped it (a busy workspace lock) may be gone.
    if (readState(record)?.revertIncomplete && !(await revertSwitch(record)).complete) {
      throw coded("neo_revert_incomplete", "the previous Neo restore is incomplete");
    }
    let workspaces = switchInventory();
    const state = readState(record);
    const mode = state?.state;
    if (workspaces.length === 0) return { required: false };
    if (mode !== "complete" && mode !== "skipped" && !(state?.adopted === true)) {
      throw coded("neo_sidecar_pending", "the Neo vectors must be re-embedded (neo run) or explicitly skipped (neo skip) before switching");
    }
    const sourceSpace = record.source.fingerprintId;
    const root = rootOf(record);
    if (mode === "skipped") {
      for (const w of workspaces) w.store.markVectorSpace({ space: sourceSpace, reason: "skipped" });
      return { required: true, mode: "skipped", workspaces: workspaces.length };
    }
    let remaining = 0;
    for (const w of workspaces) {
      w.pending = pendingItems(w, sidecarDir(root, w.name));
      remaining += w.pending.todo.length;
    }
    if (remaining > limits.freezeMaxIds) {
      throw coded("neo_sidecar_incomplete", `${remaining} Neo candidates still need a vector; run the Neo re-embedding again`);
    }
    if (remaining > 0) {
      const provider = await withinGateTime(gateDeadline, () => getProvider(record));
      for (const w of workspaces) {
        await embedMissing(record, provider, w, sidecarDir(root, w.name), w.pending, { gateDeadline });
      }
      // Re-read after the asynchronous embeddings. Do not publish a revision
      // that changed or became stale while the provider was working.
      workspaces = switchInventory();
      for (const w of workspaces) {
        w.pending = pendingItems(w, sidecarDir(root, w.name));
        if (w.pending.todo.length) throw coded("neo_sidecar_incomplete", "Neo candidates changed during catch-up; switch again");
      }
    }
    const adopted = [];
    const dropped = {};
    try {
      // Persist the adoption before the first workspace is touched: a crash in the loop must leave a marker,
      // so recovery restores from neo-backup and discard keeps the backup.
      writeState(record, { ...(state || {}), adopted: true, adoptedWorkspaces: null, adoptStartedAt: now() });
      for (const w of workspaces) {
        const dir = sidecarDir(root, w.name);
        if (w.pending.hashes.size === 0) {
          dropped[w.name] = w.liveVectors;
          // Vectors exist but none is re-embeddable (all stale): they belong to the old space.
          w.store.markVectorSpace({ space: sourceSpace, reason: "no_candidates" });
          continue;
        }
        adopted.push(w);
        const result = w.store.adoptVectorSidecar({
          sourceDir: dir,
          hashes: w.pending.hashes,
          backupDir: backupDir(root, w.name),
          space: record.target.fingerprintId,
          generation: record.target.generation,
          now: now(),
        });
        if (result.adopted === true) {
          // Vectors without a source text (stale candidates, records gone from the journals) cannot be re-embedded.
          // They leave the live index; the previous sidecar stays in neo-backup until the migration is discarded.
          dropped[w.name] = w.liveVectors - w.pending.hashes.size;
        }
        if (result.adopted === false && result.reason === "empty_sidecar") w.store.markVectorSpace({ space: sourceSpace, reason: "no_candidates" });
      }
    } catch (error) {
      const restoreFailed = [];
      for (const w of adopted) {
        try {
          if (!restoreWorkspace(record, root, w.store, w.name).clean) restoreFailed.push(w.name);
        } catch (restoreError) {
          restoreFailed.push(w.name);
          safeWarn(logger, "reembedding neo sidecar restore", restoreError, { workspace: w.name });
        }
      }
      try {
        // Nothing left adopted: clear the marker. A workspace that could not be restored keeps it, so the revert retries.
        if (restoreFailed.length > 0) writeState(record, { ...(state || {}), adopted: true, adoptedWorkspaces: restoreFailed, revertIncomplete: true, revertFailed: restoreFailed });
        else writeState(record, { ...(state || {}), adopted: false });
      } catch (stateError) {
        safeWarn(logger, "reembedding neo sidecar adoption state", stateError);
      }
      throw error;
    }
    // The live index now belongs to the target space; keep the old engine from reading it before it is replaced.
    setNeoVectorSpace(neoRoot, sourceSpace);
    const unmigratedVectors = Object.fromEntries(Object.entries(dropped).filter(([, count]) => count > 0));
    const droppedTotal = Object.values(unmigratedVectors).reduce((sum, count) => sum + count, 0);
    if (droppedTotal > 0) safeDebug(logger, "reembedding neo sidecar unmigrated vectors", `${droppedTotal} vectors stay in neo-backup`);
    writeState(record, { ...(state || {}), state: "complete", adopted: true, adoptedAt: now(), adoptedWorkspaces: adopted.map(w => w.name), unmigratedVectors });
    return { required: true, mode: "complete", workspaces: workspaces.length, adopted: adopted.length, unmigratedVectors };
  };

  /** Give one workspace its previous sidecar back; also clean when the failed adoption never touched it. */
  function restoreWorkspace(record, root, store, name) {
    const result = store.restoreVectorSidecar({
      backupDir: backupDir(root, name), space: record.target.fingerprintId, generation: record.target.generation,
    });
    const restored = result?.restored === true;
    return { restored, clean: restored || result?.reason === "not_adopted" };
  }

  /**
   * Undo `prepareSwitch` (switch failed or was rolled back): restore the previous sidecars. Idempotent.
   * A workspace that cannot be opened or restored is reported in `failed`; the state then stays `adopted` with
   * `revertIncomplete`, so the next call retries it and the backup in `neo-backup` is never released.
   */
  const revertSwitch = async (record) => {
    if (!record?.receipts?.copy) return { reverted: 0, failed: [], complete: true };
    const root = generationPath(record.target.generation);
    if (!root) return { reverted: 0, failed: [], complete: true };
    const state = readState(record);
    if (state?.adopted !== true) return { reverted: 0, failed: [], complete: true };
    if (state.state === "unknown") throw coded("neo_revert_incomplete", "Neo backup ownership is unknown");
    let reverted = 0;
    const failed = [];
    const base = join(root, "neo-backup");
    const names = new Set(state.adoptedWorkspaces ?? (existsSync(base) ? readdirSync(base) : []));
    for (const name of state.revertFailed ?? []) names.add(name);
    for (const name of names) {
      try {
        const store = openStore(name);
        const result = restoreWorkspace(record, root, store, name);
        if (result.restored) reverted++;
        else if (!result.clean) failed.push(name);
      } catch (error) {
        failed.push(name);
        safeWarn(logger, "reembedding neo sidecar revert", error, { workspace: name });
      }
    }
    if (failed.length > 0) {
      writeState(record, { ...state, revertIncomplete: true, revertFailed: failed });
      return { reverted, failed, complete: false };
    }
    writeState(record, { ...state, adopted: false, revertIncomplete: false, revertFailed: [], revertedAt: now() });
    return { reverted, failed: [], complete: true };
  };

  /** True while the target generation holds the only copy of the previous Neo vectors (adopted, not reverted). */
  const holdsBackup = (record) => {
    if (!record?.receipts?.copy) return false;
    const state = readState(record);
    return state?.adopted === true && state.adoptedWorkspaces?.length !== 0;
  };

  const whenIdle = async () => { if (job) await job; };
  const stop = async () => { pauseRequested = true; await whenIdle(); };

  return Object.freeze({ scan, start, pause, skip, status, prepareSwitch, revertSwitch, holdsBackup, whenIdle, stop });
}
