/** Read-only view of the re-embedding capabilities for the dashboard "Embedding" card (secret-free). */

import { safeDebug } from "../safe-logging.js";
import { listReembeddingTargets } from "../reembedding/targets.js";

const MAX_MIGRATIONS = 6;
const MAX_MESSAGE = 300;

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Rows a pass changed: the driver reports `{copied, replaced, deleted, skipped}`, the card shows one number. */
function changedRows(changes) {
  if (!changes || typeof changes !== "object") return null;
  return finite((changes.copied ?? 0) + (changes.replaced ?? 0) + (changes.deleted ?? 0));
}

function sideSummary(side) {
  const fp = side?.fingerprint;
  return fp ? { provider: fp.provider ?? null, model: fp.model ?? null, dimensions: finite(fp.dimensions) } : null;
}

function migrationSummary(record, targetIsActive) {
  return {
    id: record.id,
    state: record.state,
    space: record.space ?? "text",
    updatedAt: finite(typeof record.updatedAt === "string" ? Date.parse(record.updatedAt) : record.updatedAt),
    source: sideSummary(record.source),
    target: sideSummary(record.target),
    targetActive: targetIsActive(record) === true,
    ...(record.error
      ? { error: { code: typeof record.error.code === "string" ? record.error.code : null, message: String(record.error.message ?? "").slice(0, MAX_MESSAGE) } }
      : {}),
  };
}

function progressSummary(progress) {
  if (!progress || typeof progress !== "object") return null;
  return {
    phase: typeof progress.phase === "string" ? progress.phase : null,
    pass: finite(progress.pass),
    percent: finite(progress.percent),
    rowsDone: finite(progress.rowsDone),
    rowsTotal: finite(progress.rowsTotal),
    rowsPerSec: finite(progress.rowsPerSec),
    etaMs: finite(progress.etaMs),
    paused: progress.paused === true,
    changes: changedRows(progress.changes),
    freezeMs: finite(progress.freezeMs),
  };
}

const MAX_NEO_WORKSPACES = 12;
const MAX_CLEANUP_ROWS = 10;

function neoSummary(status) {
  if (!status || typeof status !== "object") return null;
  const workspaces = status.workspaces && typeof status.workspaces === "object" ? status.workspaces : {};
  const unmigrated = status.unmigratedVectors && typeof status.unmigratedVectors === "object" ? status.unmigratedVectors : {};
  return {
    state: typeof status.state === "string" ? status.state : "pending",
    active: status.active === true,
    adopted: status.adopted === true,
    revertIncomplete: status.revertIncomplete === true,
    rowsDone: finite(status.rowsDone),
    rowsTotal: finite(status.rowsTotal),
    percent: finite(status.percent),
    rowsPerSec: finite(status.rowsPerSec),
    etaMs: finite(status.etaMs),
    ...(status.error ? { error: { code: typeof status.error.code === "string" ? status.error.code : null, message: String(status.error.message ?? "").slice(0, MAX_MESSAGE) } } : {}),
    workspaces: Object.entries(workspaces).slice(0, MAX_NEO_WORKSPACES).map(([name, entry]) => ({
      name: String(name).slice(0, 80),
      total: finite(entry?.total),
      done: finite(entry?.done),
      behavior: finite(entry?.behavior),
      turn: finite(entry?.turn),
      stale: finite(entry?.stale),
      missing: finite(entry?.missing),
      unmigrated: finite(typeof unmigrated[name] === "number" ? unmigrated[name] : unmigrated[name]?.count),
    })),
  };
}

/** Trim the last cleanup report (a dry run or an applied run) to what the card shows; no paths. */
function cleanupSummary(last) {
  const result = last?.result;
  if (!result || typeof result !== "object") return null;
  const list = (value) => (Array.isArray(value) ? value : []);
  const keptReasons = {};
  for (const entry of list(result.kept)) {
    const reason = typeof entry?.reason === "string" ? entry.reason : "other";
    keptReasons[reason] = (keptReasons[reason] ?? 0) + 1;
  }
  const row = (entry) => ({
    generation: String(entry?.generation ?? "").slice(0, 80),
    bytes: finite(entry?.bytes),
    ageDays: finite(entry?.ageDays),
  });
  return {
    at: finite(last.at),
    dryRun: result.dryRun !== false,
    graceDays: finite(result.graceDays),
    candidates: list(result.candidates).slice(0, MAX_CLEANUP_ROWS).map(row),
    candidateCount: list(result.candidates).length,
    removed: list(result.removed).slice(0, MAX_CLEANUP_ROWS).map(row),
    removedCount: list(result.removed).length,
    failed: list(result.failed).slice(0, MAX_CLEANUP_ROWS).map((entry) => ({
      generation: String(entry?.generation ?? "").slice(0, 80),
      code: typeof entry?.code === "string" ? entry.code : null,
    })),
    kept: keptReasons,
  };
}

function estimateSummary(last) {
  if (!last?.result) return null;
  const { result } = last;
  return {
    label: last.label,
    kind: last.kind,
    fingerprintId: last.fingerprintId,
    at: finite(last.at),
    space: result.space ?? "text",
    source: result.source ?? null,
    target: result.target ?? null,
    dimensions: result.dimensions ?? null,
    totals: result.totals ?? null,
    price: result.price ?? null,
    duration: result.duration ?? null,
    probed: result.probed === true,
    warnings: [...new Set([...(Array.isArray(result.warnings) ? result.warnings : []), ...(Array.isArray(last.warnings) ? last.warnings : [])])].slice(0, 8),
  };
}

function egressSummary(egress) {
  try {
    return egress.list().slice(0, 50).map((entry) => ({ host: String(entry.host), hostHash: String(entry.hostHash), acknowledgedAt: String(entry.acknowledgedAt) }));
  } catch (error) {
    safeDebug(null, "reembedding.egress-list", error);
    return [];
  }
}

/**
 * Describe what the dashboard may offer for re-embedding. Without any 7.27 capability this returns null and the
 * card keeps its 7.26 shape.
 * @param {object} options Capability objects of the engine plus the last estimate.
 * @returns {object|null}
 */
export function describeReembeddingForDashboard({
  migrationId = null, driver, lifecycle, estimate, switchRuntime, stateStore, activeFingerprint, lastEstimate = null,
  neoSidecar = null, lastCleanup = null, egress = null,
} = {}) {
  const capabilities = {
    estimate: typeof estimate === "function",
    run: typeof driver?.start === "function",
    pause: typeof driver?.pause === "function",
    cancel: typeof lifecycle?.cancel === "function",
    discard: typeof lifecycle?.discard === "function",
    switchback: typeof switchRuntime?.rollbackSwitch === "function",
    neo: typeof neoSidecar?.start === "function",
    catchup: typeof driver?.catchUp === "function",
    cleanup: typeof lifecycle?.cleanup === "function",
  };
  if (!Object.values(capabilities).some(Boolean)) return null;
  // 7.27.0: per-host egress acknowledgement of own endpoints; not a reason by itself to show the card.
  const egressAvailable = typeof egress?.acknowledge === "function";
  if (egressAvailable) capabilities.egress = true;
  const active = typeof activeFingerprint === "function" ? activeFingerprint() : null;
  const targetIsActive = (record) => Boolean(active) && record?.target?.fingerprint?.provider === active.provider
    && record.target.fingerprint.model === active.model && record.target.fingerprint.dimensions === active.dimensions;
  let catalog = { space: "text", targets: [] };
  try {
    catalog = listReembeddingTargets({ activeFingerprint: active ?? undefined });
  } catch {
    // The catalog is advice; the card still works with typed fields.
  }
  const live = migrationId && typeof driver?.status === "function" ? driver.status(migrationId) : null;
  const records = typeof stateStore?.list === "function" ? stateStore.list().slice(-MAX_MIGRATIONS) : [];
  return {
    capabilities,
    space: catalog.space,
    targets: catalog.targets,
    estimate: estimateSummary(lastEstimate),
    active: live?.active === true,
    progress: progressSummary(live?.progress),
    neo: capabilities.neo && migrationId && typeof neoSidecar?.status === "function" ? neoSummary(neoSidecar.status(migrationId)) : null,
    cleanup: cleanupSummary(lastCleanup),
    ...(egressAvailable ? { egress: egressSummary(egress) } : {}),
    migrations: records.map((record) => migrationSummary(record, targetIsActive)),
  };
}
