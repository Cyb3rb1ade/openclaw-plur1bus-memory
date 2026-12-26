import { analysisPairId, firstRecordText } from "./record-schema.js";
import { analysisPairEvidence, buildRecordIndex, commonRecordAgentId, recordReferences, unreadableCount, DEEP_ANALYSIS_RECORD_COLLECTIONS } from "./record-index.js";
import { analysisResult, writeRecords } from "./record-writer.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

function normalizedClaim(record) {
  const text = [record.statement, record.summary, record.text, record.title]
    .find(value => typeof value === "string" && value.trim());
  return (text ?? "").toLowerCase().replace(/\s+/g, " ").trim();
}

export function buildSemanticConflictGraph(rawConfig, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, proposals: [], count: 0, applied: false, reason: "mutation_policy_denied" };
  }
  const index = buildRecordIndex(rawConfig, {
    ...options,
    collections: options.collections || DEEP_ANALYSIS_RECORD_COLLECTIONS,
    deepReviewInput: options.deepReviewInput ?? true,
  });
  const proposals = [];
  const records = index.identified.map(record => ({
    ...record,
    target: firstRecordText(record.target).trim(),
    memoryIds: recordReferences(record.memoryIds, record.memory_ids).map(id => firstRecordText(id).trim()).filter(Boolean),
  })).filter(record => record.target || record.memoryIds.length);
  for (let i = 0; i < records.length; i += 1) {
    for (let j = i + 1; j < records.length; j += 1) {
      const a = records[i];
      const b = records[j];
      const ca = normalizedClaim(a);
      const cb = normalizedClaim(b);
      const sameTarget = (a.target && a.target === b.target) || a.memoryIds.some(id => b.memoryIds.includes(id));
      const incompatibleStatus = new Set([a.status, b.status]).has("active") && new Set([a.status, b.status]).has("superseded");
      const likelyNegation = ca.includes(" not ") && ca.replace(" not ", " ") === cb || cb.includes(" not ") && cb.replace(" not ", " ") === ca;
      if (sameTarget && (incompatibleStatus || likelyNegation)) {
        proposals.push({
          type: "semantic_conflict",
          agentId: commonRecordAgentId([a, b], options.agentId),
          id: analysisPairId("sem", a, b),
          status: "pending",
          risk: "high",
          target: a.target || b.target || "",
          summary: "Likely semantic conflict candidate.",
          evidence: analysisPairEvidence(a, b),
          sourceRefs: [a.path, b.path].filter(Boolean),
          confidence: likelyNegation ? 0.82 : 0.65,
        });
      }
    }
  }
  const result = analysisResult(writeRecords(rawConfig, proposals, options));
  return { ...result, proposals, ...unreadableCount(index.unreadable) };
}
