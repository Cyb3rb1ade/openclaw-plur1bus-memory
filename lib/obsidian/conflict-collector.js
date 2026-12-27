import { isTrustedScope } from "./adversarial-deep.js";
import { buildRecordIndex, commonRecordAgentId, recordAgentId, recordReferences, DEEP_ANALYSIS_RECORD_COLLECTIONS } from "./record-index.js";
import { firstRecordText, recordTimeMs, normalizeNowMs } from "./record-schema.js";

export function collectStructuralConflicts(rawConfig, options = {}) {
  const nowMs = normalizeNowMs(options.now);
  const index = buildRecordIndex(rawConfig, {
    ...options,
    collections: options.collections || DEEP_ANALYSIS_RECORD_COLLECTIONS,
    deepReviewInput: options.deepReviewInput ?? true,
  });
  const conflicts = [];
  const byTarget = new Map();
  for (const record of index.identified) {
    const target = firstRecordText(record.target, recordReferences(record.memoryIds, record.memory_ids)[0], record.plur1bus_id).trim();
    if (!target) continue;
    const list = byTarget.get(target) || [];
    list.push(record);
    byTarget.set(target, list);
  }
  for (const [target, records] of byTarget.entries()) {
    const agentId = commonRecordAgentId(records, options.agentId);
    const statuses = new Set(records.map((record) => String(record.status || "")));
    if (statuses.has("active") && statuses.has("superseded")) {
      const reason = "Target has both active and superseded records.";
      conflicts.push({ agentId, type: "conflict", id: `conflict-${target}`, target, status: "pending", risk: "medium", reason, summary: reason, sourceRefs: records.map((r) => r.path).filter(Boolean) });
    }
    const scopes = new Set(records.map((record) => String(record.scope || "")));
    if (scopes.has("agent_private") && scopes.has("global_user")) {
      const reason = "Target appears in private and global scope without explicit promotion evidence.";
      conflicts.push({ agentId, type: "conflict", id: `scope-${target}`, target, status: "pending", risk: "high", reason, summary: reason, sourceRefs: records.map((r) => r.path).filter(Boolean) });
    }
  }
  for (const record of index.identified) {
    const id = firstRecordText(record.plur1bus_id).trim();
    if (!id) continue;
    const agentId = recordAgentId(record, options.agentId);
    if (record.status === "active" && recordTimeMs(record.staleAfter, record.stale_after) < nowMs) {
      const reason = "Record is active but staleAfter is in the past.";
      // The stale-pending prefix belongs to pending approvals.
      const prefix = id.startsWith("pending-") ? "overdue" : "stale";
      conflicts.push({ agentId, type: "stale_decision", id: `${prefix}-${id}`, target: id, status: "pending", risk: "medium", reason, summary: reason, sourceRefs: [record.path].filter(Boolean) });
    }
    const assistant = [record.trustLevel, record.origin, record.origin?.kind, record.origin?.source]
      .some(value => typeof value === "string" && /assistant/i.test(value));
    if (assistant && isTrustedScope(record.scope, record.status)) {
      const reason = "Assistant-originated assertion appears promoted too far.";
      conflicts.push({ agentId, type: "conflict", id: `weak-evidence-${id}`, target: id, status: "pending", risk: "high", reason, summary: reason, sourceRefs: [record.path].filter(Boolean) });
    }
  }
  return conflicts;
}

