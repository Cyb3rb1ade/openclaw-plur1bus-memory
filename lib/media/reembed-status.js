/**
 * lib/media/reembed-status.js: the read-only status of the media re-embedding for the card (design media-switch-design.md 6.2, package B1-13b).
 *
 * Reads the room register and the state file of the media migrations (`readMigrationStateFile`: creates nothing) and the two small lists of the
 * latest record (`exclusions/`, `stranded/`). No backend, no provider, no table is opened and no directory is created, so the call is fit for an
 * `operator.read` request that the card repeats every few seconds. The answer holds numbers, booleans and closed codes only: never a path, a row id,
 * a reason text or a content.
 *
 * Loaded only behind `mediaSpace.enabled` (dynamic `import()` from `lib/media/admin.js`).
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { readMigrationStateFile } from "../reembedding/state-store.js";
import { resolveInside } from "../sql-safety.js";
import { safeDebug } from "../safe-logging.js";
import { LEGACY_MEDIA_GENERATION, mediaRegisterPaths, readRegister, roomKey } from "./generation-register.js";

const UNFINISHED = new Set(["planned", "confirmed", "running", "validating", "ready_to_switch"]);
const MID_SWITCH = new Set(["switching", "rollback_planned", "rolling_back"]);
const STRANDED_STATES = Object.freeze(["blob_missing", "too_large", "no_decoder", "blob_changed", "rejected", "modality_unsupported", "embed_failed"]);
const PLAN_ROW_KEYS = Object.freeze(["total", "migratable", ...STRANDED_STATES]);
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const HISTORY_LIMIT = 4;
const OVER = new Set(["cancelled", "failed", "rolled_back"]);

/** Bytes of a directory tree, bounded (entries and depth); 0 for a missing one. Symbolic links are not followed. */
function treeBytes(root) {
  let bytes = 0;
  let seen = 0;
  const walk = (dir, depth) => {
    let names;
    try { names = readdirSync(dir, { withFileTypes: true }); } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") safeDebug(null, "media.status.size", error);
      return;
    }
    for (const entry of names) {
      if (++seen > 50_000) return;
      if (entry.isSymbolicLink()) continue;
      const path = resolveInside(dir, entry.name);
      if (entry.isDirectory()) { if (depth < 8) walk(path, depth + 1); continue; }
      try { bytes += statSync(path).size; } catch (error) { safeDebug(null, "media.status.size", error); }
    }
  };
  walk(root, 0);
  return bytes;
}

const num = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);
// Profile ids of the configuration are code-shaped (same shape as the config schema); anything else (a path, a text) is dropped.
const PROFILE_ID_RE = /^[a-z][a-z0-9._-]{0,47}$/;
const profileId = (value) => (typeof value === "string" && PROFILE_ID_RE.test(value) ? value : null);
const code = (value) => (typeof value === "string" && CODE_RE.test(value) ? value : null);

function readList(stateRoot, folder, id) {
  try {
    const parsed = JSON.parse(readFileSync(resolveInside(stateRoot, folder, `${id}.json`), "utf8"));
    return Array.isArray(parsed?.rows) ? parsed.rows : [];
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") safeDebug(null, "media.status.list", error);
    return [];
  }
}

/**
 * Status block `reembed` of `plur1bus.media.status`.
 * @param {object} input
 * @param {string} input.baseDbPath
 * @param {number|null} [input.builtEpoch] Epoch of the register the running store was built with (`null` while unknown).
 * @param {string|null} [input.builtRoom] Room key the running store was built with (`roomKey` of the register at that time); a restart is needed when the register names another one.
 * @param {boolean} [input.sealed] Whether the store is sealed (a switch happened in this process).
 * @param {{waiting?: number, cap?: number, full?: number}} [input.queue] Queue numbers over all agents.
 * @param {{activeId?: string|null, configuredId?: string|null, mismatch?: boolean, activeMissing?: boolean}|null} [input.profile] Profile choice of the worker.
 * @param {string|null} [input.runningId] Id of the migration whose copy job runs in this process (the record alone cannot tell: `passActive` survives a pause and a crash).
 * @param {string[]} [input.targets] Ids of the profiles a migration can target.
 * @returns {object} Numbers, booleans and codes only.
 */
export function readReembedStatus({ baseDbPath, builtEpoch = null, builtRoom = null, sealed = false, queue = {}, profile = null, targets = [], runningId = null } = {}) {
  const out = {
    configured: true,
    register: { present: false, activeLegacy: true, epoch: 0, builtEpoch: builtEpoch ?? null, sealed: sealed === true, retained: [], code: null },
    queue: { waiting: num(queue.waiting), cap: num(queue.cap), full: num(queue.full) },
    profile: {
      activeId: profileId(profile?.activeId),
      configuredId: profileId(profile?.configuredId),
      mismatch: profile?.mismatch === true, activeMissing: profile?.activeMissing === true,
    },
    targets: (Array.isArray(targets) ? targets : []).filter((id) => typeof id === "string").map((id) => id.slice(0, 128)),
    latest: null,
    history: [],
  };
  let register = null;
  try {
    register = readRegister({ baseDbPath });
    out.register = {
      ...out.register, present: register.present, activeLegacy: register.active.generation === LEGACY_MEDIA_GENERATION, epoch: register.epoch,
      retained: register.retained.map((entry) => ({ role: entry.role, strandedRows: num(entry.strandedRows), discardPending: entry.discardPending === true, discarding: entry.discarding === true })),
    };
  } catch (error) {
    // A damaged or missing register is a code, never a text.
    out.register.code = code(error?.code) ?? "media_register_invalid";
    safeDebug(null, "media.status.register", error);
  }
  let records = [];
  try {
    records = Object.values(readMigrationStateFile(mediaRegisterPaths(baseDbPath).stateRoot).migrations).filter((record) => record.space === "media");
  } catch (error) {
    safeDebug(null, "media.status.state", error);
    out.latest = { error: { code: "reembedding_state_invalid" } };
    return out;
  }
  records.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
  // A record that is over and whose target is discarded offers nothing any more: the migration the room lives on comes back then.
  const latest = records.findLast((record) => !(OVER.has(record.state) && record.receipts?.discarded)) ?? records.at(-1) ?? null;
  // `latest` stays the last entry: the card lists the others as the history.
  out.history = [...records.filter((record) => record !== latest), ...(latest ? [latest] : [])].slice(-HISTORY_LIMIT)
    .map((record) => ({ id: record.id, state: record.state, at: Date.parse(record.updatedAt) || null }));
  const { stateRoot } = mediaRegisterPaths(baseDbPath);
  const unresolved = records.some((record) => MID_SWITCH.has(record.state));
  const restart = sealed === true || (register !== null && (builtRoom !== null ? builtRoom !== roomKey(register) : builtEpoch !== null && builtEpoch !== register.epoch));
  const busy = records.some((record) => UNFINISHED.has(record.state) || MID_SWITCH.has(record.state));
  // `canPlan` also covers a failed register read: nothing is planned on a room that cannot be read.
  const canPlan = out.register.code === null && !busy && !restart && out.targets.length > 0;
  const none = { plan: canPlan, run: false, pause: false, catchup: false, cancel: false, switch: false, switchback: false, rollback: false, discardTarget: false, discardPrevious: false, discardHolder: false, discardRolledBack: false };
  if (!latest) {
    out.latest = { id: null, state: null, error: null, progress: null, plan: null, validation: null, switchCatchUp: null, embedFailed: { count: 0 }, can: none, switchbackPreview: null, discardPreview: null };
    return out;
  }
  const copy = latest.receipts?.copy ?? null;
  const rows = latest.receipts?.media?.rows ?? null;
  const validation = latest.receipts?.validation ?? null;
  const catchUp = latest.receipts?.switchCatchUp ?? null;
  const active = register?.active?.generation ?? null;
  const retained = register?.retained ?? [];
  const previous = retained.find((entry) => entry.role === "previous" && entry.generation === latest.source?.generation && !entry.discardPending && !entry.discarding) ?? null;
  const heldPrevious = retained.some((entry) => entry.role !== "rolledBack" && entry.generation === latest.source?.generation && !entry.discarding);
  // Older generations a counter-migration leaves behind (`holder`): they are discarded under their own scope, with the same rules as the previous one.
  const holders = retained.filter((entry) => entry.role === "holder" && !entry.discarding);
  const heldRolledBack = retained.some((entry) => entry.role === "rolledBack" && entry.generation === latest.target?.generation);
  const state = latest.state;
  const jobRuns = runningId === latest.id;
  const isActive = jobRuns && (state === "running" || state === "validating");
  const stranded = readList(stateRoot, "stranded", latest.id);
  const strandedCounts = Object.fromEntries(STRANDED_STATES.map((name) => [name, stranded.filter((row) => row?.state === name).length]));
  // The rows that stayed behind in the holders: the lists of the migrations that retired them (a row counts once).
  const holderRows = new Map();
  for (const migrationId of new Set(holders.map((entry) => entry.migrationId).filter((id) => typeof id === "string"))) {
    for (const row of readList(stateRoot, "stranded", migrationId)) if (row && typeof row.id === "string") holderRows.set(`${row.agentId}:${row.id}`, row.state);
  }
  const holderPreview = {
    count: holders.length,
    stranded: Object.fromEntries(STRANDED_STATES.map((name) => [name, [...holderRows.values()].filter((value) => value === name).length])),
  };
  out.latest = {
    id: latest.id, state, error: latest.error?.code ? { code: code(latest.error.code) ?? "failed" } : null,
    progress: copy ? {
      phase: code(copy.phase), pass: num(copy.pass), rowsDone: num(copy.passRowsDone), rowsTotal: num(copy.passRowsTotal),
      percent: copy.passRowsTotal > 0 ? Math.min(100, Math.round((copy.passRowsDone / copy.passRowsTotal) * 100)) : (state === "ready_to_switch" || state === "completed" ? 100 : 0),
      etaMs: Number.isFinite(copy.etaMs) ? num(copy.etaMs) : null, paused: copy.paused === true, active: isActive,
    } : null,
    plan: rows ? {
      rows: Object.fromEntries(PLAN_ROW_KEYS.map((key) => [key, num(rows[key])])),
      ...(latest.receipts?.planEstimate ? { ...(typeof latest.receipts.planEstimate.profile === "string" ? { profile: latest.receipts.planEstimate.profile.slice(0, 48) } : {}), files: { image: num(latest.receipts.planEstimate.files?.image), audio: num(latest.receipts.planEstimate.files?.audio) },
        estimatedMs: { minMs: num(latest.receipts.planEstimate.estimatedMs?.minMs), maxMs: num(latest.receipts.planEstimate.estimatedMs?.maxMs) }, egressBytes: num(latest.receipts.planEstimate.egressBytes) } : {}),
    } : null,
    validation: validation ? { rows: num(validation.rows), probed: num(validation.probed), freezeMs: num(copy?.freezeMs), finalDeltaRows: num(copy?.changes ? (copy.changes.copied ?? 0) + (copy.changes.replaced ?? 0) + (copy.changes.deleted ?? 0) : 0) } : null,
    switchCatchUp: catchUp ? { rows: num(catchUp.rows), ms: num(catchUp.ms) } : null,
    embedFailed: { count: readList(stateRoot, "exclusions", latest.id).length },
    can: {
      plan: canPlan,
      run: out.register.code === null && !jobRuns && (state === "planned" || state === "confirmed" || state === "running" || (state === "validating" && copy !== null)) && !restart,
      pause: state === "running" && isActive,
      catchup: state === "ready_to_switch" && !restart,
      cancel: UNFINISHED.has(state),
      switch: state === "ready_to_switch" && validation?.semanticRecall === true && !restart && !unresolved && active === latest.source?.generation,
      switchback: state === "completed" && previous !== null && active === latest.target?.generation && !unresolved,
      // A counter-migration needs something to go back to: the old generation or an older one that is still kept.
      rollback: state === "completed" && active === latest.target?.generation && !restart && (previous !== null || holders.length > 0),
      discardTarget: (state === "cancelled" || state === "failed") && !latest.receipts?.discarded,
      discardPrevious: state === "completed" && heldPrevious && !unresolved && !latest.receipts?.discardedPrevious,
      discardHolder: state === "completed" && holders.length > 0 && active === latest.target?.generation && !unresolved,
      discardRolledBack: state === "rolled_back" && heldRolledBack && !latest.receipts?.discarded,
    },
    // Only the answer of the preview action carries these: the read path opens no table.
    switchbackPreview: null,
    discardPreview: (state === "cancelled" || state === "failed") && latest.target?.generation && !latest.receipts?.discarded
      ? { stranded: strandedCounts, bytes: treeBytes(resolveInside(stateRoot, "generations", String(latest.target.generation))) }
      : state === "completed" || state === "rolled_back" ? { stranded: strandedCounts, bytes: null, ...(state === "completed" ? { holder: holderPreview } : {}), ...(state === "rolled_back" ? { uniqueRows: num(retained.find((entry) => entry.role === "rolledBack" && entry.generation === latest.target?.generation)?.strandedRows) } : {}) } : null,
  };
  return out;
}
