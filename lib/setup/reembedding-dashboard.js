/** Read-only view of the re-embedding capabilities for the dashboard "Embedding" card (secret-free). */

import { listReembeddingTargets } from "../reembedding/targets.js";

const MAX_MIGRATIONS = 6;
const MAX_MESSAGE = 300;

function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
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
    changes: finite(progress.changes),
    freezeMs: finite(progress.freezeMs),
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

/**
 * Describe what the dashboard may offer for re-embedding. Without any 7.27 capability this returns null and the
 * card keeps its 7.26 shape.
 * @param {object} options Capability objects of the engine plus the last estimate.
 * @returns {object|null}
 */
export function describeReembeddingForDashboard({
  migrationId = null, driver, lifecycle, estimate, switchRuntime, stateStore, activeFingerprint, lastEstimate = null,
} = {}) {
  const capabilities = {
    estimate: typeof estimate === "function",
    run: typeof driver?.start === "function",
    pause: typeof driver?.pause === "function",
    cancel: typeof lifecycle?.cancel === "function",
    discard: typeof lifecycle?.discard === "function",
    switchback: typeof switchRuntime?.rollbackSwitch === "function",
  };
  if (!Object.values(capabilities).some(Boolean)) return null;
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
    migrations: records.map((record) => migrationSummary(record, targetIsActive)),
  };
}
