import { resolveReviewPath, reportSlug } from "./safe-paths.js";
import { buildManagedBlock } from "./managed-blocks.js";
import { writeGeneratedNote } from "./record-writer.js";
import { buildRecordIndex, referencesRecord, DEEP_ANALYSIS_RECORD_COLLECTIONS, isGeneratedDeepAnalysisRecord, unreadableCount, unreadableLine } from "./record-index.js";
import { usableRecordId } from "./property-normalizer.js";
import { analyzeImpact } from "./impact-analysis.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

const FINDING_RECORD_TYPES = new Set(["conflict", "semantic_conflict", "stale_decision", "task"]);

export function buildMemoryExplanation(rawConfig, id, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, id, path: "", found: false, related: 0, applied: false, reason: "mutation_policy_denied" };
  }
  const index = buildRecordIndex(rawConfig, options);
  const record = index.byId[id] || (typeof options.findRecord === "function" ? options.findRecord(id) : null);
  const nonGeneratedRecords = index.records.filter((item) => !isGeneratedDeepAnalysisRecord(item));
  const mirrorPath = record?.ambiguousMirror ? undefined : record?.mirrorPath;
  const related = nonGeneratedRecords.filter((item) => referencesRecord(item, id, mirrorPath));
  const impactRecords = Array.isArray(options.records)
    ? options.records.filter((item) => !isGeneratedDeepAnalysisRecord(item) && !FINDING_RECORD_TYPES.has(item?.plur1bus_type || item?.type || ""))
    : options.records;
  const impactResult = options.deep
    ? analyzeImpact(rawConfig, id, {
        ...options,
        collections: DEEP_ANALYSIS_RECORD_COLLECTIONS,
        deepReviewInput: true,
        singleTarget: true,
        records: impactRecords,
      })
    : null;
  const impact = impactResult?.impacts || [];
  const safeRecord = record ? (() => { const { body: _body, ...rest } = record; return rest; })() : null;
  const body = [
    `# Memory Explanation: ${id}`,
    "",
    "This page explains available provenance. Missing data is not invented.",
    "",
    ...unreadableLine(index.unreadable.size).flatMap(line => [line, ""]),
    "## Record",
    "",
    safeRecord ? JSON.stringify(safeRecord, null, 2) : "Record unavailable in current context.",
    "",
    "## Related Records",
    "",
    related.length ? related.map((item) => {
      const label = [item.plur1bus_id, item.id].find(usableRecordId);
      return label === undefined ? `- ${item.path || "unknown"}` : `- ${label}: ${item.path || ""}`;
    }).join("\n") : "- None found.",
    "",
    "## Impact Analysis",
    "",
    impact.length ? impact.map((item) => `- ${item.target}: ${item.summary}`).join("\n") : "- Not run or no impact records generated.",
    "",
    "## Safety",
    "",
    "- Explanatory only; no promotion, demotion, tombstone, prune, or sharing occurred.",
    "",
  ].join("\n").replaceAll("<!--", "&lt;!--");
  const rel = `memory-explanations/${reportSlug(id, "memory")}.md`;
  const blockId = "memory-explanation";
  const noteRes = writeGeneratedNote(
    resolveReviewPath(rawConfig, rel, options),
    buildManagedBlock({ id: blockId, body }),
    blockId,
    options.mutationPolicy, null, String(id),
  );
  const failedPaths = [];
  if (!noteRes.ok) failedPaths.push(rel);
  if (Array.isArray(impactResult?.failedPaths)) failedPaths.push(...impactResult.failedPaths);
  const impactOk = impactResult ? impactResult.ok !== false : true;
  return {
    ok: noteRes.ok && impactOk,
    id,
    path: rel,
    found: Boolean(record),
    related: related.length,
    impactCount: impact.length,
    failedPaths,
    ...unreadableCount(index.unreadable),
  };
}
