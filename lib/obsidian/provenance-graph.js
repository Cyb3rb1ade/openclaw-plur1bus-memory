import { buildRecordIndex, entryOf, recordAgentId, recordReferences, reviewBundleKey, unreadableCount, DEEP_ANALYSIS_RECORD_COLLECTIONS } from "./record-index.js";
import { reportSlug } from "./safe-paths.js";
import { analysisResult, writeRecords } from "./record-writer.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

export function buildProvenanceGraph(rawConfig, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, records: [], count: 0, applied: false, reason: "mutation_policy_denied" };
  }
  const { identified: records, unreadable } = buildRecordIndex(rawConfig, {
    ...options,
    collections: options.collections || DEEP_ANALYSIS_RECORD_COLLECTIONS,
    deepReviewInput: options.deepReviewInput ?? true,
  });
  const provenance = records.map((record) => ({
    type: "provenance",
    id: `prov-${record.plur1bus_id || record.id}`,
    status: "current",
    risk: "low",
    scope: record.scope,
    trustLevel: record.trustLevel,
    origin: record.origin,
    storedBy: record.storedBy,
    agentId: recordAgentId(record, options.agentId),
    memoryIds: recordReferences(record.memoryIds, record.memory_ids),
    sourceRefs: recordReferences(record.sourceRefs, record.source_refs),
    reviewBundleId: reviewBundleKey(record) || "",
    summary: `Provenance mirror for ${record.plur1bus_id || record.id}`,
  }));
  const result = analysisResult(writeRecords(rawConfig, provenance, options));
  return { ...result, records: provenance.map((row, i) => entryOf(records[i], { ...row, id: reportSlug(row.id, "provenance") })), ...unreadableCount(unreadable) };
}
