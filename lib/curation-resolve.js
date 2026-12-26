/**
 * lib/curation-resolve.js — human keep/drop for neo conflict records.
 */

import { latestById, transitionRecordStatus } from "./neo-arch.js";

function isBehaviorCardTarget(store, record, ctx = {}) {
  if (ctx.kind === "behavior") return true;
  if (ctx.kind === "candidate") return false;
  const reader = store?.maintenance ?? store;
  if (typeof reader?.readBehaviorCards !== "function") return false;
  const behaviorRows = latestById(reader.readBehaviorCards(10_000));
  if (!behaviorRows.some((row) => row?.id === record.id)) return false;
  if (typeof reader?.readCandidates === "function") {
    const candidateRows = latestById(reader.readCandidates(10_000));
    if (candidateRows.some((row) => row?.id === record.id)) {
      return record.kind === "behavior_card" || record.recordType === "behavior";
    }
  }
  return true;
}

/**
 * Resolve a Neo conflict candidate or BehaviorCard by appending a promoted/demoted revision
 * to the record's own journal.
 * @param {object} store neo store with appendCandidates / appendBehaviorCards
 * @param {object|null} recordOrId
 * @param {"keep"|"drop"} action
 * @param {{authorized?: boolean, kind?: "candidate"|"behavior"}} [ctx]
 * @returns {{ok: boolean, reason?: string, status?: string}}
 */
export function resolveCurationRecord(store, recordOrId, action, ctx = {}) {
  if (ctx.authorized !== true) return { ok: false, reason: "unauthorized" };
  if (action !== "keep" && action !== "drop") {
    return { ok: false, reason: "invalid_action" };
  }
  const record = recordOrId && typeof recordOrId === "object"
    ? recordOrId
    : null;
  if (!record || !record.id) return { ok: false, reason: "not_found" };
  const next = action === "keep" ? "promoted" : "demoted";
  const updated = transitionRecordStatus(record, next);
  if (isBehaviorCardTarget(store, record, ctx)) {
    if (typeof store?.appendBehaviorCards !== "function") {
      return { ok: false, reason: "unsupported_store" };
    }
    store.appendBehaviorCards([updated]);
  } else {
    store.appendCandidates([updated]);
  }
  return { ok: true, status: updated.status };
}
