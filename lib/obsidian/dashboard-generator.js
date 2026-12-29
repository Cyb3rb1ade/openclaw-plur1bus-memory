import { lstatSync, readFileSync } from "node:fs";
import { formatFrontmatter, parseFrontmatter } from "./frontmatter.js";
import { buildManagedBlock } from "./managed-blocks.js";
import { generatedReceipt, writeGeneratedNote } from "./record-writer.js";
import { usableRecordId } from "./property-normalizer.js";
import { buildRecordIndex, recordAgentId, unreadableCount, unreadableLine } from "./record-index.js";
import { normalizeNowIso } from "./record-schema.js";
import { canonicalVaultTarget, resolveReviewPath } from "./safe-paths.js";
import { dataviewTableBlock } from "./dataview-generator.js";
import { BASE_DEFINITIONS, CLOSED_RECORD_STATUSES } from "./bases-generator.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

const BASE_FILE_BY_TYPE = new Map(BASE_DEFINITIONS.map(([fileName, type]) => [type, fileName]));

export const DASHBOARD_DEFINITIONS = Object.freeze([
  ["index.md", "source", "PLUR1BUS Living Dashboard", "sources"],
  ["memory-candidates.md", "memory_candidate", "Memory Candidates", "memory-candidates"],
  ["review-queue.md", "review_item", "Review Queue", "review-items"],
  ["conflicts.md", "conflict", "Conflicts", "conflicts"],
  ["stale-decisions.md", "stale_decision", "Stale Decisions", "stale-decisions"],
  ["agents.md", "agent", "Agents", "agents"],
  ["sources.md", "source", "Sources", "sources"],
  ["tasks.md", "task", "Tasks", "tasks"],
  ["projects.md", "project", "Projects", "projects"],
  ["semantic-conflicts.md", "semantic_conflict", "Semantic Conflicts", "semantic-conflicts"],
  ["duplicate-candidates.md", "duplicate_candidate", "Duplicate Candidates", "duplicate-candidates"],
  ["provenance.md", "provenance", "Provenance", "provenance"],
  ["memory-health.md", "impact_analysis", "Memory Health", "impact-analysis"],
  ["impact-analysis.md", "impact_analysis", "Impact Analysis", "impact-analysis"],
]);

function tableRows(records) {
  if (!records.length) return "| ID | Status | Risk | Scope | Trust | Agent | Updated |\n|---|---|---|---|---|---|---|\n| none | - | - | - | - | - | - |";
  return [
    "| ID | Status | Risk | Scope | Trust | Agent | Updated |",
    "|---|---|---|---|---|---|---|",
    ...records.slice(0, 100).map(record => {
      const id = record.plur1bus_id || record.id;
      const cell = value => String(value ?? "").replace(/[\r\n]+/g, " ").replaceAll("|", "\\|").replaceAll("<!--", "&lt;!--");
      const link = record.ambiguousMirror ? `${cell(id || "record")} (ambiguous mirror)`
        : record.mirrorPath ? `[[${cell(record.mirrorPath)}\\|${cell(id || "record")}]]` : `${cell(id || "record")} (${record.mirrorUnknown ? "mirror unreadable" : "no mirror"})`;
      const updated = [record.updatedAt, record.updated_at].find(value => usableRecordId(value) || value instanceof Date);
      return "| " + [link, ...[record.status, record.risk, record.scope, record.trustLevel, recordAgentId(record), updated].map(cell)].join(" | ") + " |";
    }),
  ].join("\n");
}

const pendingReview = r => !r.status || r.status === "pending";

export function reviewProgressSection(records) {
  const pending = records.filter(pendingReview).length;
  const applied = records.filter((r) => r.status === "applied").length;
  const rejected = records.filter((r) => r.status === "rejected").length;
  const total = records.length;
  return [
    "## Review Progress",
    "",
    `- Pending review items: ${pending}`,
    `- Applied: ${applied}`,
    `- Rejected: ${rejected}`,
    `- Total tracked: ${total}`,
    "",
    "> Use /plur1bus review show to see the active ReviewBundle queue.",
  ].join("\n");
}

/** Header fields that identify a generated dashboard. */
export const dashboardHeader = collection => ({ plur1bus_type: "dashboard", dashboard: collection, generatedBy: "plur1bus-4.2.18" });

export function renderDashboard({ title, type, collection, records, config, generatedAt, baseAvailable = false, unreadable = 0 }) {
  const dataviewEnabled = config.optionalIntegrations?.dataview === true || config.dashboardLayer?.dataview === true;
  const basesEnabled = config.optionalIntegrations?.bases === true || config.dashboardLayer?.bases === true;
  const reviewQueueNote = collection === "review-items"
    ? "This dashboard lists generated review_item records only. ReviewBundle queues are shown with /plur1bus review; 0 records here does not mean there are no pending ReviewBundle items."
    : "";
  // U5: freshness timestamp so users know how current the dashboard is
  const ts = generatedAt ? String(generatedAt).slice(0, 16).replace("T", " ") : new Date().toISOString().slice(0, 16).replace("T", " ");
  const body = [
    `# ${title}`,
    "",
    `> 🔄 Last updated: ${ts} | Obsidian dashboard output. PLUR1BUS/LanceDB remains authoritative memory.`,
    reviewQueueNote ? `> ${reviewQueueNote}` : "",
    "",
    "## Static Summary",
    "",
    `- Records: ${records.length}`,
    `- Open/pending: ${records.filter(collection === "review-items" ? pendingReview : record => !CLOSED_RECORD_STATUSES.includes(record.status)).length}`,
    ...unreadableLine(unreadable),
    "",
    // U1: review-queue dashboard gets a progress section
    ...(collection === "review-items" ? [reviewProgressSection(records), ""] : []),
    "## Records",
    "",
    tableRows(records),
    "",
    // The leading line break ends the table and survives the filter below.
    basesEnabled ? "\n" + (baseAvailable ? `Base: [[bases/${BASE_FILE_BY_TYPE.get(type)}]]`
      : "Build this view with `/plur1bus obsidian bases build`.") : "",
    dataviewEnabled ? "## Dataview\n\n" + dataviewTableBlock({ collection, type, reviewRoot: config.reviewRoot || "plur1bus" }) : "",
    "",
  ].filter((line) => line !== "").join("\n");
  return formatFrontmatter({
    ...dashboardHeader(collection),
    authoritative: false,
  }, buildManagedBlock({ id: `dashboard-${collection}`, version: "4.2.18", body }));
}

/** The file's own rendering if nothing but the time would change, otherwise null. */
function renderUnchanged(render, vaultPath, targetPath) {
  const current = canonicalVaultTarget(vaultPath, targetPath);
  if (!current || !lstatSync(current, { throwIfNoEntry: false })?.isFile()) return null;
  let text;
  try {
    text = readFileSync(current, "utf8").replaceAll("\r\n", "\n");
  } catch {
    return null; // The writer reports an unreadable file.
  }
  const at = /^> 🔄 Last updated: (\d{4}-\d\d-\d\d \d\d:\d\d) \|/m.exec(text)?.[1];
  const same = at && render(at);
  return same && text.includes(parseFrontmatter(same).body.trim()) ? same : null;
}

/**
 * Refresh only intact dashboard blocks and report all conflicting files. An
 * unchanged dashboard keeps its file and its time, so that an automatic run
 * does not touch the whole vault. `renewTimestamp` writes it anyway.
 */
export function generateDashboards(rawConfig, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, generated: [], count: 0, applied: false, reason: "mutation_policy_denied" };
  }
  const index = buildRecordIndex(rawConfig, options);
  const generatedAt = normalizeNowIso(options.now);
  const generated = [], conflicts = [];
  let written = 0, inaccessible = 0;
  for (const [fileName, type, title, collection] of DASHBOARD_DEFINITIONS) {
    const rel = `dashboards/${fileName}`;
    const records = index.byType[type] || [];
    const { vaultPath, targetPath } = resolveReviewPath(rawConfig, rel, options);
    if (options.existingOnly) {
      const current = canonicalVaultTarget(vaultPath, targetPath);
      if (!current || !lstatSync(current, { throwIfNoEntry: false })?.isFile()
          || !generatedReceipt(options.mutationPolicy, current).exists()) continue;
    }
    let baseAvailable = false;
    if (rawConfig.optionalIntegrations?.bases === true || rawConfig.dashboardLayer?.bases === true) {
      const base = resolveReviewPath(rawConfig, "dashboards/bases/" + BASE_FILE_BY_TYPE.get(type), options);
      const target = canonicalVaultTarget(base.vaultPath, base.targetPath);
      baseAvailable = Boolean(target && lstatSync(target, { throwIfNoEntry: false })?.isFile());
    }
    const render = at => renderDashboard({ title, type, collection, records, config: rawConfig, generatedAt: at, baseAvailable,
      unreadable: [...index.unreadable].filter(path => path === "records/" || path.startsWith(`records/${collection}/`)).length });
    const fresh = (!options.renewTimestamp && renderUnchanged(render, vaultPath, targetPath)) || render(generatedAt);
    const result = writeGeneratedNote({ vaultPath, targetPath }, fresh, `dashboard-${collection}`, options.mutationPolicy);
    if (!result.ok) {
      conflicts.push(rel);
      if (result.inaccessible) inaccessible++;
      continue;
    }
    if (result.changed) written++;
    generated.push(rel);
  }
  return { ok: !conflicts.length, generated, count: generated.length, conflicts,
    writes: { written, unchanged: generated.length - written, conflicts: conflicts.length }, ...(inaccessible ? { inaccessible } : {}), ...unreadableCount(index.unreadable) };
}
