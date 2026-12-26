import { buildRecordIndex, recordAgentId, recordReferences, referencesRecord, unreadableCount, DEEP_ANALYSIS_RECORD_COLLECTIONS } from "./record-index.js";
import { reportSlug } from "./safe-paths.js";
import { analysisResult, writeRecords } from "./record-writer.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

export function analyzeImpact(rawConfig, target = "all", options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, target, impacts: [], count: 0, applied: false, reason: "mutation_policy_denied" };
  }
  const index = buildRecordIndex(rawConfig, {
    ...options,
    collections: options.collections || DEEP_ANALYSIS_RECORD_COLLECTIONS,
    deepReviewInput: options.deepReviewInput ?? true,
  });
  const source = index.byId[target];
  const mirrorPath = source?.ambiguousMirror ? undefined : source?.mirrorPath;
  const selected = target === "all" && !options.singleTarget ? index.identified
    : index.identified.filter(record => referencesRecord(record, target, mirrorPath));
  // An earlier analysis can name a mirror in a folder that cannot be read now.
  const impacts = selected.filter(record => !record.mirrorUnknown).map((record) => ({
    type: "impact_analysis",
    id: reportSlug(`impact-${record.plur1bus_id || record.id}`, "impact"),
    status: "proposal_only",
    agentId: recordAgentId(record, options.agentId),
    risk: record.risk || "low",
    target: record.plur1bus_id || record.id,
    memoryIds: recordReferences(record.memoryIds, record.memory_ids),
    sourceRefs: recordReferences([record.path], recordReferences(record.sourceRefs, record.source_refs)),
    summary: "Explanatory impact analysis only. Does not alter recall ranking or memory truth.",
    possibleImpact: [
      "May appear in Auto-Recall if stored in LanceDB and relevant.",
      "May relate to project dashboards or decisions.",
      "Review conflicts and duplicates before promotion.",
    ],
  }));
  const writeResults = writeRecords(rawConfig, impacts, options);
  const result = analysisResult(writeResults);
  const failedPaths = writeResults.filter((r) => !r.ok).map((r) => r.path);
  return { ...result, target, impacts, failedPaths, ...unreadableCount(index.unreadable) };
}
