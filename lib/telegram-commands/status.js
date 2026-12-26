/**
 * /status — pure renderer.
 *
 * Expects already aggregated data (see ./status-data.js for the
 * collector). No I/O here, so the renderer remains easily testable.
 *
 * Data form:
 *   {
 *     memory:       { cardCount: number, lastUpdateMinutes: number },
 *     sync:         { active: boolean, devices: number },
 *     plausibility: { lastRun: string (ISO) | null },
 *     issues:       Array<{
 *                     key, title, reason, howToFix, whatItDoes, whatYouLose
 *                   }>,
 *   }
 */

import { t } from "../i18n.js";

// Relations as the supersession model names them, with their names in an English reply.
const RELATIONS = { ERSETZT: "REPLACES", "ERGÄNZT": "EXTENDS", WIDERSPRICHT: "CONTRADICTS", WIEDERHOLT: "REPEATS", "UNABHÄNGIG": "INDEPENDENT" };

function formatLastRun(iso, lang = "en", tone = "default") {
  if (!iso) return t("status.unknown", { lang, tone });
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toISOString().replace("T", " ").replace(/\..*$/, " UTC");
  } catch (_) {
    return iso;
  }
}

/**
 * Render aggregated PLUR1BUS status data.
 * @param {object} data
 * @param {{lang?: string, tone?: string}} [opts]
 * @returns {string}
 */
export function renderStatus(data, opts = {}) {
  const { lang = "en", tone = "default" } = opts;
  const text = (key, vars) => t(`status.${key}`, { lang, tone, vars });
  const decimal = (value) => (lang === "de" ? value.toFixed(1).replace(".", ",") : value.toFixed(1));
  const memory = data?.memory || {};
  const sync = data?.sync || {};
  const plausibility = data?.plausibility || {};
  const issues = Array.isArray(data?.issues) ? data.issues : [];
  const graphRecall = data?.graphRecall || {};
  const obsidianSync = data?.obsidianSync || {};
  const llmResultCache = data?.llmResultCache || null;
  const emotional = data?.emotional;

  const overallEmoji = issues.length === 0 ? "🟢" : "🟡";
  const headlineWord = issues.length === 0
    ? t("status.headline_ok", { lang, tone })
    : t("status.headline_issues", { lang, tone, vars: { count: issues.length } });

  const lines = [];
  lines.push(`${overallEmoji} PLUR1BUS-Status — ${headlineWord}`);
  lines.push("");
  if (Number.isFinite(memory.lastUpdateMinutes)) {
    lines.push(t("status.memory_count_updated", { lang, tone, vars: { count: memory.cardCount ?? t("status.unknown", { lang, tone }), minutes: memory.lastUpdateMinutes } }));
  } else {
    lines.push(t("status.memory_count", { lang, tone, vars: { count: memory.cardCount ?? t("status.unknown", { lang, tone }) } }));
  }
  if (sync.active === true) {
    lines.push(t("status.vault_sync_active", { lang, tone, vars: { devices: sync.devices } }));
  } else if (sync.active === false) {
    lines.push(t("status.vault_sync_inactive", { lang, tone }));
  } else {
    lines.push(t("status.vault_sync_unconfigured", { lang, tone, vars: { status: sync.status || t("status.unknown", { lang, tone }) } }));
  }
  lines.push(t("status.plausibility", { lang, tone, vars: { lastRun: formatLastRun(plausibility.lastRun, lang, tone) } }));
  if (emotional) {
    const moodEmoji = emotional.emoji || "😐";
    lines.push(t("status.mood", { lang, tone, vars: { emoji: moodEmoji, label: emotional.label || t("status.unknown", { lang, tone }), intensity: emotional.intensity || t("status.unknown", { lang, tone }) } }));
  }

  if (typeof data?.experienceLine === "string" && data.experienceLine) lines.push(data.experienceLine);
  if (typeof data?.decisionLine === "string" && data.decisionLine) lines.push(data.decisionLine);
  if (typeof data?.skillDefaultLine === "string" && data.skillDefaultLine) lines.push(data.skillDefaultLine);

  // Graph-Recall Metriken
  if (graphRecall.edgesTotal !== null || graphRecall.recallLatencyMs !== null) {
    lines.push("");
    lines.push(`🔗 Graph-Recall`);
    if (Number.isFinite(graphRecall.edgesTotal)) {
      lines.push(text("graph_edges", { count: graphRecall.edgesTotal }));
    }
    if (graphRecall.edgesByType) {
      const typeStr = Object.entries(graphRecall.edgesByType)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      lines.push(text("graph_by_type", { types: typeStr }));
    }
    if (Number.isFinite(graphRecall.hydrationMissRate)) {
      lines.push(text("graph_hydration_miss", { rate: decimal(graphRecall.hydrationMissRate * 100) }));
    }
    if (Number.isFinite(graphRecall.recallLatencyMs)) {
      lines.push(text("graph_latency", { ms: graphRecall.recallLatencyMs }));
    }
  }

  // Obsidian Sync Metriken
  if (obsidianSync.filesScanned !== null || obsidianSync.filesSkipped !== null) {
    lines.push("");
    lines.push(text("obsidian_heading"));
    if (Number.isFinite(obsidianSync.filesScanned)) {
      lines.push(text("obsidian_scanned", { count: obsidianSync.filesScanned }));
    }
    if (Number.isFinite(obsidianSync.filesSkipped)) {
      lines.push(text("obsidian_skipped", { count: obsidianSync.filesSkipped }));
    }
    if (Number.isFinite(obsidianSync.filesWritten)) {
      lines.push(text("obsidian_written", { count: obsidianSync.filesWritten }));
    }
  }

  if (llmResultCache) {
    const requests = Number.isFinite(llmResultCache.requests) ? llmResultCache.requests : 0;
    const hits = Number.isFinite(llmResultCache.hits) ? llmResultCache.hits : 0;
    const hitRate = Number.isFinite(llmResultCache.hitRate) ? llmResultCache.hitRate : 0;
    const memoryHits = Number.isFinite(llmResultCache.memoryHits) ? llmResultCache.memoryHits : 0;
    const persistHits = Number.isFinite(llmResultCache.persistHits) ? llmResultCache.persistHits : 0;
    const avoidedInputTokens = Number.isFinite(llmResultCache.avoidedInputTokens)
      ? llmResultCache.avoidedInputTokens
      : 0;
    const avoidedOutputTokens = Number.isFinite(llmResultCache.avoidedOutputTokens)
      ? llmResultCache.avoidedOutputTokens
      : 0;
    const persistence = llmResultCache.persistActive
      ? "active"
      : (llmResultCache.persistConfigured ? "inactive" : "off");
    const whole = (value) => value.toLocaleString(lang === "de" ? "de-DE" : "en-US");

    lines.push("");
    lines.push(text("llm_cache_heading"));
    lines.push(text("llm_cache_rate", { rate: decimal(hitRate * 100), hits, requests }));
    lines.push(text("llm_cache_hits", { memory: memoryHits, persistent: persistHits }));
    lines.push(text("llm_cache_tokens", { input: whole(avoidedInputTokens), output: whole(avoidedOutputTokens) }));
    lines.push(text(`llm_cache_persist_${persistence}`));
  }

  if (data?.supersession) {
    const { mode, scan, classes, recall, backfill } = data.supersession;
    const causes = counts => text("supersession_causes", { timeout: counts?.timeout ?? 0, provider: counts?.provider ?? 0, invalid: counts?.invalid ?? 0 });
    lines.push("", text("supersession_heading", { mode }));
    if (mode === "off") {
      lines.push(text("supersession_off"));
    } else {
      if (scan) {
        const tally = Object.entries(RELATIONS)
          .map(([relation, english]) => `${lang === "en" ? english : relation} ${classes[relation] ?? 0}`).join(" · ");
        lines.push(text("supersession_scan", { checked: scan.checked, failed: scan.failed, causes: causes(scan.failures), skipped: scan.skippedTables ?? 0, ms: scan.ms }), `  ${tally}`);
      }
      if (backfill) {
        const cursor = backfill.cursorAt ? new Date(backfill.cursorAt).toISOString() : "—";
        lines.push(text("supersession_backfill", {
          paused: backfill.enabled ? "" : text("supersession_paused"), checked: backfill.checkedRows, eligible: backfill.eligibleRows,
          calls: backfill.callsToday, cursor, done: text(backfill.done ? "yes" : "no"),
          open: backfill.openFailures, final: backfill.finalFailures, causes: causes(backfill.failures),
        }));
      }
      lines.push(text("supersession_recall", { recalls: recall.recalls, avg: decimal(recall.avgMs), max: recall.maxMs, timeouts: recall.timeouts, rate: decimal(recall.timeoutRate * 100) }));
      lines.push(text("supersession_marked", { marked: recall.marked, inserted: recall.inserted, plannedMarked: recall.plannedMarked, plannedInserted: recall.plannedInserted, ms: recall.ms }));
    }
  }

  if (issues.length > 0) {
    lines.push("");
    lines.push(t("status.issues_header", { lang, tone }));
    for (const issue of issues) {
      lines.push("");
      lines.push(`🟡 ${issue.title || issue.key || t("status.unknown", { lang, tone })}`);
      if (issue.reason) lines.push(t("status.issue_reason", { lang, tone, vars: { reason: issue.reason } }));
      if (issue.whatItDoes) lines.push(t("status.issue_what_it_does", { lang, tone, vars: { text: issue.whatItDoes } }));
      if (issue.whatYouLose) lines.push(t("status.issue_what_you_lose", { lang, tone, vars: { text: issue.whatYouLose } }));
      if (issue.howToFix) lines.push(t("status.issue_how_to_fix", { lang, tone, vars: { text: issue.howToFix } }));
    }
  }

  return lines.join("\n");
}
