import { redactError } from "../safe-logging.js";
import { createMigrationConfirmation } from "./confirmation.js";

/**
 * 7.27.0 re-embedding lifecycle: cancel, discard, grace-period cleanup and
 * confirmation re-issue. Nothing here runs on its own; every function is an
 * explicit operator action.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_GRACE_DAYS = 14;
const DEFAULT_TOKEN_TTL_MS = 15 * 60 * 1000;
const MAX_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const CANCELLABLE = new Set(["planned", "confirmed", "running", "validating", "ready_to_switch"]);
const DISCARDABLE = new Set(["cancelled", "failed", "rolled_back"]);
const TERMINAL = new Set(["completed", "failed", "rolled_back", "cancelled"]);
const REISSUABLE = new Set(["planned", "confirmed", "running", "validating", "ready_to_switch"]);

function coded(code, message) {
  const error = new Error(message || code);
  error.code = code;
  return error;
}

/**
 * Build the lifecycle controller.
 * @param {object} deps
 * @param {object} deps.stateStore Durable migration state store.
 * @param {object} deps.backend Lance generation backend (listGenerations/removeGeneration).
 * @param {object} [deps.driver] Copy driver; a running job is paused before a cancel.
 * @param {() => (object|Promise<object>)} [deps.readActiveSelection] Returns `{generation}` of the persisted selection.
 * @param {(entry: object) => boolean} deps.appendAudit Destructive-op audit writer; a falsy result refuses the removal.
 * @param {() => number} [deps.now] Clock.
 * @param {() => (string|null)} [deps.activeGeneration] Generation the running backend serves, if any.
 * @param {object} [deps.neoSidecar] Neo sidecar hooks (pause, whenIdle, revertSwitch, holdsBackup); a running Neo job is stopped and an adopted sidecar is restored before cancel/discard.
 * @returns {object} cancel, discard, cleanup, reissueToken.
 */
export function createReembeddingLifecycle({
  stateStore,
  backend,
  driver = null,
  readActiveSelection = null,
  appendAudit,
  now = Date.now,
  activeGeneration = () => null,
  neoSidecar = null,
} = {}) {
  if (!stateStore || typeof stateStore.transition !== "function") throw new Error("reembedding state store is required");
  if (!backend || typeof backend.removeGeneration !== "function" || typeof backend.listGenerations !== "function") {
    throw new Error("reembedding backend with generation removal is required");
  }
  if (typeof appendAudit !== "function") throw new Error("reembedding destructive-op audit capability is required");

  const protectedGenerations = async () => {
    const set = new Set();
    const fixed = activeGeneration();
    if (fixed) set.add(fixed);
    const selection = readActiveSelection ? await readActiveSelection() : null;
    if (selection?.generation) set.add(selection.generation);
    return set;
  };

  const referencedByLiveRecord = (generation, records) => records.some((record) => (
    !TERMINAL.has(record.state) && (record.target?.generation === generation || record.source?.generation === generation)
  ));

  // Stop a running Neo job and give an adopted sidecar back before the generation (and its neo-backup) can go.
  const releaseNeoSidecar = async (record) => {
    if (!neoSidecar) return;
    await neoSidecar.pause?.({ id: record.id });
    await neoSidecar.whenIdle?.();
    const result = await neoSidecar.revertSwitch?.(record);
    if (result && result.complete === false) {
      throw coded("neo_revert_incomplete", `the previous Neo vectors could not be restored for: ${(result.failed || []).join(", ")}`);
    }
  };

  /** Stop the job (if any) and end the migration; the target generation stays until discard(). */
  const cancel = async ({ id, reason = "operator" } = {}) => {
    let record = stateStore.get(id);
    if (!record) throw coded("migration_not_found", "reembedding migration not found");
    if (!CANCELLABLE.has(record.state)) throw coded("cancel_not_allowed", `reembedding cancel requires an unfinished migration; found ${record.state}`);
    if (driver?.status(id)?.active) await driver.pause({ id });
    record = stateStore.get(id);
    if (!CANCELLABLE.has(record.state)) throw coded("cancel_not_allowed", `reembedding cancel requires an unfinished migration; found ${record.state}`);
    await releaseNeoSidecar(record);
    record = stateStore.get(id);
    if (!CANCELLABLE.has(record.state)) throw coded("cancel_not_allowed", `reembedding cancel requires an unfinished migration; found ${record.state}`);
    const copy = record.receipts?.copy;
    return stateStore.transition(id, record.state, "cancelled", {
      expectedRevision: record.revision,
      patch: {
        error: { code: "cancelled", message: String(reason).slice(0, 200), at: now() },
        receipts: {
          ...(record.receipts || {}),
          ...(copy ? { copy: { ...copy, phase: "cancelled", passActive: false, paused: false } } : {}),
          cancelled: { at: now(), fromState: record.state },
        },
      },
    });
  };

  const removeFor = async (generation, record, protect) => {
    const audited = appendAudit({
      event: "reembedding.generation_discard",
      migrationId: record?.id ?? null,
      generation,
      at: now(),
    });
    if (!audited) throw coded("audit_failed", "reembedding discard audit write failed; destructive removal refused");
    return backend.removeGeneration(generation, { protect });
  };

  const markDiscarded = async (record, generation, bytes) => {
    const current = stateStore.get(record.id);
    if (!current) return current;
    return stateStore.update(current.id, {
      expectedRevision: current.revision,
      patch: {
        receipts: { ...(current.receipts || {}), targetCreated: false, discarded: { at: now(), generation, bytes } },
      },
    });
  };

  /** Remove the target generation of a cancelled, failed or rolled-back migration. */
  const discard = async ({ id } = {}) => {
    const record = stateStore.get(id);
    if (!record) throw coded("migration_not_found", "reembedding migration not found");
    if (!DISCARDABLE.has(record.state)) throw coded("discard_not_allowed", `reembedding discard requires a cancelled, failed or rolled_back migration; found ${record.state}`);
    if (driver?.status(id)?.active) throw coded("discard_not_allowed", "reembedding copy job is still running");
    const generation = record.target?.generation;
    if (!generation) throw coded("discard_not_allowed", "migration has no target generation");
    const protect = await protectedGenerations();
    if (protect.has(generation)) throw coded("discard_active_generation", "the target generation is the active generation");
    const records = stateStore.list();
    if (records.some((other) => other.id !== id && referencedByLiveRecord(generation, [other]))) {
      throw coded("discard_generation_in_use", "another unfinished migration uses this generation");
    }
    if (record.receipts?.discarded) return { id, generation, removed: false, bytes: 0, alreadyDiscarded: true };
    await releaseNeoSidecar(record);
    if (neoSidecar?.holdsBackup?.(record)) throw coded("neo_backup_held", "the target generation holds the previous Neo vectors");
    const result = await removeFor(generation, record, protect);
    await markDiscarded(record, generation, result.bytes);
    return { id, generation, removed: result.removed, bytes: result.bytes };
  };

  /**
   * Remove generation directories nobody needs any more. Dry run unless `apply === true`. A directory is kept while it is
   * active, used by an unfinished migration, or touched less than `graceDays` ago (by a record or on disk). The source of a
   * completed migration is its rollback target and therefore also waits for the grace period.
   */
  const cleanup = async ({ graceDays = DEFAULT_GRACE_DAYS, apply = false } = {}) => {
    if (!Number.isFinite(graceDays) || graceDays < 0 || graceDays > 3650) throw coded("invalid_grace", "invalid reembedding grace period");
    const graceMs = graceDays * DAY_MS;
    const at = now();
    const protect = await protectedGenerations();
    const records = stateStore.list();
    const generations = await backend.listGenerations();
    const candidates = [];
    const kept = [];
    for (const entry of generations) {
      const generation = entry.generation;
      if (protect.has(generation)) { kept.push({ generation, reason: "active" }); continue; }
      if (referencedByLiveRecord(generation, records)) { kept.push({ generation, reason: "in_use" }); continue; }
      const related = records.filter((record) => record.target?.generation === generation || record.source?.generation === generation);
      // Directories nobody owns (no record, or no readable manifest) are reported, never removed here.
      if (related.length === 0 || !entry.manifest) { kept.push({ generation, reason: "unowned" }); continue; }
      if (neoSidecar?.holdsBackup && related.some((record) => record.target?.generation === generation && neoSidecar.holdsBackup(record))) { kept.push({ generation, reason: "neo_backup" }); continue; }
      const touched = Math.max(
        entry.mtimeMs,
        ...related.map((record) => Date.parse(record.updatedAt)).filter(Number.isFinite),
      );
      const ageMs = at - touched;
      if (ageMs < graceMs) { kept.push({ generation, reason: "grace", ageDays: Math.floor(ageMs / DAY_MS) }); continue; }
      candidates.push({ generation, bytes: entry.bytes, ageDays: Math.floor(ageMs / DAY_MS), migrations: related.map((record) => record.id) });
    }
    const removed = [];
    const failed = [];
    if (apply === true) {
      for (const candidate of candidates) {
        try {
          const result = await removeFor(candidate.generation, null, protect);
          removed.push({ ...candidate, bytes: result.bytes });
          for (const id of candidate.migrations) {
            const record = stateStore.get(id);
            if (record && TERMINAL.has(record.state) && record.target?.generation === candidate.generation) {
              await markDiscarded(record, candidate.generation, result.bytes);
            }
          }
        } catch (error) {
          failed.push({ generation: candidate.generation, code: error?.code || "remove_failed", message: redactError(error).message.slice(0, 200) });
        }
      }
    }
    return { graceDays, dryRun: apply !== true, candidates, kept, removed, failed };
  };

  /**
   * Issue a fresh confirmation token for an unfinished migration (the old token is gone after a restart; only the hash is
   * on disk). The hash stays bound to the plan digest, and the previous token stops working.
   */
  const reissueToken = async ({ id, ttlMs = DEFAULT_TOKEN_TTL_MS, randomBytes } = {}) => {
    const record = stateStore.get(id);
    if (!record) throw coded("migration_not_found", "reembedding migration not found");
    if (!REISSUABLE.has(record.state)) throw coded("reissue_not_allowed", `reembedding token re-issue requires an unfinished migration; found ${record.state}`);
    // A running job persists against the revision it holds; a concurrent write would end it in "failed".
    if (driver?.status(id)?.active) throw coded("reissue_not_allowed", "a copy job is running; pause it before re-issuing the token");
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > MAX_TOKEN_TTL_MS) throw coded("invalid_ttl", "invalid reembedding confirmation lifetime");
    const expiresAt = now() + ttlMs;
    const confirmation = createMigrationConfirmation({ planDigest: record.planDigest, expiresAt, ...(randomBytes ? { randomBytes } : {}) });
    await stateStore.update(id, {
      expectedRevision: record.revision,
      patch: { confirmation: confirmation.persisted },
    });
    return { id, token: confirmation.token, expiresAt };
  };

  return Object.freeze({ cancel, discard, cleanup, reissueToken });
}
