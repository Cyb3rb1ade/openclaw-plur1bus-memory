import { resolveReviewPath } from "./safe-paths.js";
import { buildManagedBlock, escapeManagedMarkers } from "./managed-blocks.js";
import { normalizeNowIso } from "./record-schema.js";
import { analysisResult, writeGeneratedNote, writeRecords } from "./record-writer.js";
import { collectStructuralConflicts } from "./conflict-collector.js";
import { unreadableCount, unreadableLine } from "./record-index.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

/** Report structural findings separately from rejected report and record writes. */
export function generateConflictReport(rawConfig, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, path: "", conflicts: [], count: 0, applied: false, reason: "mutation_policy_denied" };
  }
  const unreadable = options.unreadable ?? new Set();
  const conflicts = options.conflicts || collectStructuralConflicts(rawConfig, { ...options, unreadable });
  const lines = [
    "# PLUR1BUS Conflict Report",
    "",
    "Conflicts are proposal-only. No memory mutation was attempted.",
    "",
    conflicts.length ? conflicts.map((item) => `- ${item.risk || "low"}: ${item.reason} (${item.target || item.id})`).join("\n") : "- No structural conflicts found.",
    ...unreadableLine(unreadable.size),
    "",
  ];
  const rel = `conflicts/structure-${normalizeNowIso(options.now).slice(0, 10)}.md`;
  const id = "conflict-report-structure";
  const report = writeGeneratedNote(resolveReviewPath(rawConfig, rel, options),
    buildManagedBlock({ id, body: escapeManagedMarkers(lines.join("\n")) }), id, options.mutationPolicy);
  const results = writeRecords(rawConfig, conflicts.map(conflict => ({ ...conflict, type: conflict.type || "conflict" })), options);
  const { ok, writes } = analysisResult(results);
  const failedPaths = results.filter(result => !result.ok).map(result => result.path);
  if (!report.ok) failedPaths.unshift(rel);
  return { ok: ok && report.ok, path: rel, count: conflicts.length, writes, failedPaths, conflicts, ...unreadableCount(unreadable) };
}
