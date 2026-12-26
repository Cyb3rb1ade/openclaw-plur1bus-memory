/**
 * lib/jobs/consolidation-report.js — Wöchentlicher Consolidation-Report.
 *
 * Schreibt einen Markdown-Report nach /memory/consolidation/YYYY-WXX.md
 * mit Metriken aus der täglichen Konsolidierung.
 */

import { existsSync } from "node:fs";
import { describeError } from "../log-redact.js";
import { generatedBody, outputDirectory, outputFile, publishGenerated } from "../vault-output.js";

function getISOWeekInfo(date) {
  const tmp = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
  const isoYear = tmp.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const isoWeek = Math.ceil((((tmp - yearStart) / 86400000) + 1) / 7);
  return { isoYear, isoWeek };
}

/**
 * Format an ISO-8601 week identifier (`YYYY-WXX`) using the ISO week-year.
 * @param {Date} [date]
 * @returns {string}
 */
export function weekOf(date = new Date()) {
  const { isoYear, isoWeek } = getISOWeekInfo(date);
  return `${isoYear}-W${String(isoWeek).padStart(2, "0")}`;
}

/** Publish weekly metrics without copying private conflict records. */
export function writeConsolidationReport(consolidationResult, workspaceDir, { now } = {}) {
  try {
    const w = weekOf(now ? new Date(now) : new Date());
    const dir = outputDirectory(workspaceDir, ["memory", "consolidation"]);
    const path = outputFile(dir, `${w}.md`);
    const existing = existsSync(path) ? generatedBody(path) : null;

    const c = consolidationResult || {};
    const compaction = c.compaction || {};
    const conflicts = c.conflictResolution || {};

    // The week grows with every run. Candidates, clusters and checked conflicts describe the last run only.
    const total = (key, value) => (Number(value) || 0) + Number(existing?.match(new RegExp(`^${key}: (\\d+)$`, "m"))?.[1] ?? 0);
    const deleted = total("deleted", compaction.deleted);
    const merged = total("merged", compaction.merged);
    const conflictsResolved = total("conflicts_resolved", conflicts.resolved);
    const conflictsUncertain = total("conflicts_uncertain", conflicts.uncertain);

    const lines = [
      "---",
      `week: ${w}`,
      `date: ${new Date().toISOString().split("T")[0]}`,
      `type: consolidation_report`,
      `compacted: ${total("compacted", compaction.compacted)}`,
      `deleted: ${deleted}`,
      `merged: ${merged}`,
      `conflicts_resolved: ${conflictsResolved}`,
      `conflicts_uncertain: ${conflictsUncertain}`,
      `dry_run: ${c.dryRun === true}`,
      "---",
      "",
      `# Konsolidierungs-Report — ${w}`,
      "",
      `**Zeitpunkt:** ${c.timestamp || new Date().toISOString()}  `,
      `**Agent:** ${c.agent || "default"}`,
      "",
      "## Memory Compaction",
      "",
      `- **Kandidaten:** ${compaction.candidates || 0}`,
      `- **Cluster:** ${compaction.clusters || 0}`,
      `- **Gelöscht (Duplikate):** ${deleted}`,
      `- **Gemerged:** ${merged}`,
      `- **Fehler:** ${compaction.errors || 0}`,
      "",
      "## Konflikt-Auflösung",
      "",
      `- **Geprüft:** ${conflicts.scanned || 0}`,
      `- **Aufgelöst:** ${conflictsResolved}`,
      `- **Unsicher:** ${conflictsUncertain}`,
      "",
    ];

    publishGenerated(path, lines.join("\n"), existing);
    return { path, written: true };
  } catch (err) {
    return { written: false, error: describeError(err) };
  }
}
