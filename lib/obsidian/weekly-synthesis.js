import { dirname, join } from "node:path";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { buildManagedBlock, escapeManagedMarkers, validTaskMarkers } from "./managed-blocks.js";
import { usableRecordId } from "./property-normalizer.js";
import { buildRecordIndex, unreadableCount, unreadableLine } from "./record-index.js";
import { normalizeNowDate } from "./record-schema.js";
import { generatedReceipt, writeGeneratedNote } from "./record-writer.js";
import { canonicalVaultTarget, resolveReviewPath } from "./safe-paths.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

export function isoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function buildWeeklySynthesis(rawConfig, options = {}) {
  if (rawConfig?.weekly?.enabled === false) {
    return { ok: false, applied: false, skipped: "weekly disabled", reason: "weekly_disabled", generated: [], failedPaths: [] };
  }
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { ok: true, generated: [], applied: false, reason: "mutation_policy_denied" };
  }
  const week = options.week || isoWeek(normalizeNowDate(options.now));
  const index = buildRecordIndex(rawConfig, options);
  const records = index.records;
  const body = [
    `# PLUR1BUS Weekly Synthesis - ${week}`,
    "",
    "Weekly synthesis is not a ReviewBundle and never applies changes.",
    "",
    "## Current Record Counts",
    "",
    `- Records visible: ${records.length}`,
    `- Candidate records: ${(index.byType.memory_candidate || []).length}`,
    `- Conflict records: ${(index.byType.conflict || []).length + (index.byType.semantic_conflict || []).length}`,
    `- Stale decisions: ${(index.byType.stale_decision || []).length}`,
    ...unreadableLine(index.unreadable.size),
    "",
    "## Agent Activity",
    "",
    "| Agent | Records |",
    "|---|---|",
    ...Object.entries(records.reduce((acc, record) => {
      const agent = [record.agentId, record.agent_id].find(usableRecordId) ?? "unknown";
      acc[agent] = (acc[agent] ?? 0) + 1;
      return acc;
    }, Object.create(null))).map(([agent, count]) => `| ${agent} | ${count} |`),
    "",
    "## Memory Health",
    "",
    "- LanceDB/PLUR1BUS remains authoritative; dashboard records are mirrors/proposals.",
    "",
    "## Top Risks",
    "",
    records.filter(record => ["high", "critical"].includes(record.risk)).slice(0, 10).map(record => {
      const id = [record.plur1bus_id, record.id, record.path].find(usableRecordId);
      return `- ${id ?? "unknown"}: ${record.risk}`;
    }).join("\n") || "- None generated.",
    "",
    "## Recommended Next Actions",
    "",
    "- Review pending high-risk proposals before applying anything.",
    "- Keep semantic outputs proposal-only unless explicitly approved.",
    "",
  ].join("\n");
  const rel = `weekly/${week}.md`;
  const weekId = "weekly-synthesis";
  const weekRes = writeGeneratedNote(
    resolveReviewPath(rawConfig, rel, options),
    buildManagedBlock({ id: weekId, body: escapeManagedMarkers(body) }),
    weekId,
    options.mutationPolicy,
  );
  if (!weekRes.ok) return { ok: false, week, generated: [], failedPaths: [rel] };
  const indexTarget = resolveReviewPath(rawConfig, "weekly/index.md", options);
  const indexId = "weekly-index";
  const indexRes = writeGeneratedNote(
    indexTarget,
    buildManagedBlock({ id: indexId, body: renderWeeklyIndex(indexTarget, week, options.mutationPolicy) }),
    indexId,
    options.mutationPolicy,
  );
  return {
    ok: indexRes.ok,
    week,
    generated: indexRes.ok ? [rel, "weekly/index.md"] : [rel],
    failedPaths: indexRes.ok ? [] : ["weekly/index.md"],
    ...unreadableCount(index.unreadable),
  };
}

function renderWeeklyIndex(indexTarget, week, policy) {
  const weeks = new Set();
  const canonicalIndex = canonicalVaultTarget(indexTarget.vaultPath, indexTarget.targetPath);
  if (canonicalIndex) {
    let st = null;
    try { st = lstatSync(canonicalIndex, { throwIfNoEntry: false }); } catch { st = null; }
    if (st && st.isFile()) {
      try {
        const existing = readFileSync(canonicalIndex, "utf8");
        const block = existing.match(/<!-- plur1bus:managed:start id="weekly-index" [^>]+-->[\s\S]*?<!-- plur1bus:managed:end -->/)?.[0] ?? existing;
        for (const match of block.matchAll(/\[\[(\d{4}-W\d{2})\]\]/g)) {
          const file = canonicalVaultTarget(indexTarget.vaultPath, join(dirname(canonicalIndex), match[1] + ".md"));
          if (file && lstatSync(file, { throwIfNoEntry: false })?.isFile()) weeks.add(match[1]);
        }
      } catch {
        // Unreadable index falls through to writeGeneratedNote, which fails closed into failedPaths.
      }
    }
    // A report may have been committed before an earlier index conflict.
    // Recover it only from a verified report block in this weekly directory.
    const directory = dirname(canonicalIndex);
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      if (!entry.isFile() || !/^\d{4}-W\d{2}\.md$/.test(entry.name)) continue;
      if (weeks.has(entry.name.slice(0, -3)) || entry.name === week + ".md") continue;
      const path = canonicalVaultTarget(indexTarget.vaultPath, join(directory, entry.name));
      if (!path) continue;
      try {
        const receipt = generatedReceipt(policy, path);
        if (!receipt.exists()) continue;
        const text = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
        if (!validTaskMarkers(text, { taskFile: false })) continue;
        const block = text.match(/<!-- plur1bus:managed:start id="weekly-synthesis" [^>]+-->[\s\S]*?<!-- plur1bus:managed:end -->/g);
        if (block?.length === 1 && receipt.matches(block[0])) weeks.add(entry.name.slice(0, -3));
      } catch {
        // An unreadable file supplies no new evidence.
      }
    }
  }
  weeks.add(week);
  return `# PLUR1BUS Weekly Index\n\n${[...weeks].sort().map((item) => `- [[${item}]]`).join("\n")}\n`;
}
