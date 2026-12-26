/**
 * lib/feedback-log.js — Feedback-Log für kontinuierliches Lernen (Phase 1b).
 *
 * Nur sammeln + reports generieren. KEIN Auto-Tune.
 * Format: JSONL in .adaptive-learning/feedback-log.jsonl
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { readJsonl } from "./jsonl-utils.js";
import { randomUUID } from "node:crypto";
import { drainRetrievalFeedback, queueRetrievalFeedback, updateFeedbackDynamics } from "./jobs/memory-dynamics-maintenance.js";
import { safeWarn } from "./safe-logging.js";
import { writeFileAtomicSync } from "./atomic-file.js";

export const FEEDBACK_LOG_FILE = "feedback-log.jsonl";
export const FEEDBACK_REPORT_FILE = "feedback-report.json";
export const DEFAULT_MAX_FEEDBACK_LOG_ENTRIES = 5000;

const VALID_FEEDBACK = new Set(["positive", "negative", "neutral"]);

function getAdaptiveDir(workspaceDir) {
  const dir = join(workspaceDir, ".adaptive-learning");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

function getLogPath(workspaceDir) {
  return join(getAdaptiveDir(workspaceDir), FEEDBACK_LOG_FILE);
}

function getReportPath(workspaceDir) {
  return join(getAdaptiveDir(workspaceDir), FEEDBACK_REPORT_FILE);
}

function normalizeMaxEntries(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function pruneTail(entries, maxEntries) {
  if (!Number.isFinite(maxEntries) || maxEntries <= 0 || entries.length <= maxEntries) return entries;
  return entries.slice(-maxEntries);
}

function writeJsonlAtomic(path, entries) {
  const lines = entries.length > 0 ? entries.map((e) => JSON.stringify(e)).join("\n") + "\n" : "";
  writeFileAtomicSync(path, lines);
}

function buildFeedbackEntry(query, memoryId, feedback, scoreComponents, agentId) {
  if (!VALID_FEEDBACK.has(feedback)) {
    throw new Error(`Invalid feedback: "${feedback}". Must be one of: positive, negative, neutral`);
  }

  return {
    ...(agentId ? { agentId } : {}),
    timestamp: Date.now(),
    query: query ?? "",
    memoryId: memoryId ?? "",
    feedback,
    scoreComponents: scoreComponents ?? {},
  };
}

function upsertFeedbackEntries(entries, newEntries) {
  const updated = entries.slice();
  for (const entry of newEntries) {
    const existingIndex = updated.findIndex(
      (e) => e.agentId === entry.agentId && e.query === entry.query && e.memoryId === entry.memoryId
    );
    if (existingIndex >= 0) updated.splice(existingIndex, 1);
    updated.push(entry);
  }
  return updated;
}

function shouldApplyDynamics(entry, options) {
  return (
    options?.applyDynamics === true &&
    options?.dbPool &&
    options?.agentId &&
    entry.memoryId &&
    (entry.feedback === "positive" || entry.feedback === "negative")
  );
}

async function withDbLease(dbPool, agentId, fn) {
  if (typeof dbPool?.withDb === "function") return dbPool.withDb(agentId, fn);
  return fn(dbPool.getDb(agentId));
}

function prepareFeedbackDynamics(entry, options) {
  const store = entry.feedback === "positive" ? options.privateRetrievalStore?.(options.agentId) : undefined;
  if (store) queueRetrievalFeedback(store, {
    agentId: options.agentId, id: entry.memoryId, eventId: options.feedbackEventId || randomUUID(), timestamp: entry.timestamp,
  });
  return () => applyFeedbackDynamics(entry, options, store);
}

async function applyFeedbackDynamics(entry, options, store) {
  try {
    await withDbLease(options.dbPool, options.agentId, async (db) => {
      if (store) return drainRetrievalFeedback(db, store, options.agentId);
      await updateFeedbackDynamics(db, entry.memoryId, entry.feedback);
    });
  } catch (err) {
    safeWarn(options?.logger, "feedback-log.dynamics", err, {
      agentId: options?.agentId,
      memoryId: entry.memoryId,
    });
  }
}

/**
 * Schreibt einen Feedback-Eintrag atomar (tmp + rename).
 * Bei gleichem query + memoryId wird der alte Eintrag überschrieben (idempotent).
 *
 * @param {string} workspaceDir
 * @param {string} query
 * @param {string} memoryId
 * @param {"positive"|"negative"|"neutral"} feedback
 * @param {object} scoreComponents
 * @param {object} [options]
 * @returns {Promise<void>|undefined}
 */
export function recordFeedback(workspaceDir, query, memoryId, feedback, scoreComponents, options = {}) {
  const newEntry = buildFeedbackEntry(query, memoryId, feedback, scoreComponents, options.agentId);

  const logPath = getLogPath(workspaceDir);
  const entries = readJsonl(logPath);
  const maxEntries = normalizeMaxEntries(options.maxEntries, DEFAULT_MAX_FEEDBACK_LOG_ENTRIES);
  const updated = pruneTail(upsertFeedbackEntries(entries, [newEntry]), maxEntries);
  writeJsonlAtomic(logPath, updated);

  // Dynamics integration (fire-and-forget, promise returned for testability)
  if (shouldApplyDynamics(newEntry, options)) {
    return prepareFeedbackDynamics(newEntry, options)();
  }
}

/**
 * Schreibt mehrere Feedback-Einträge mit einem einzigen atomaren JSONL-Rewrite.
 *
 * @param {string} workspaceDir
 * @param {Array<{query?: string, memoryId?: string, feedback: string, scoreComponents?: object}>} feedbackEntries
 * @param {object} [options]
 * @returns {Promise<void>|undefined}
 */
export function recordFeedbackBatch(workspaceDir, feedbackEntries, options = {}) {
  const normalized = [];
  for (const item of feedbackEntries || []) {
    normalized.push(buildFeedbackEntry(item?.query, item?.memoryId, item?.feedback, item?.scoreComponents, options.agentId));
  }
  if (normalized.length === 0) return undefined;

  const logPath = getLogPath(workspaceDir);
  const entries = readJsonl(logPath);
  const maxEntries = normalizeMaxEntries(options.maxEntries, DEFAULT_MAX_FEEDBACK_LOG_ENTRIES);
  const updated = pruneTail(upsertFeedbackEntries(entries, normalized), maxEntries);
  writeJsonlAtomic(logPath, updated);

  const dynamicEntries = normalized.filter((entry) => shouldApplyDynamics(entry, options));
  if (dynamicEntries.length > 0) {
    const tasks = dynamicEntries.map(entry => prepareFeedbackDynamics(entry, options));
    const run = async () => {
      for (const task of tasks) await task();
    };
    // 7.12.30: Ein Aufrufer im Prompt-Hook uebergibt die DB-Arbeit einer
    // Warteschlange statt darauf zu warten (bis zu zwoelf LanceDB-Updates je
    // Turn, ~1,2 s je Update auf fragmentierten Tabellen).
    if (typeof options.dynamicsScheduler === "function") {
      options.dynamicsScheduler(run, { entries: dynamicEntries.length });
      return undefined;
    }
    return run();
  }
}

/**
 * Liest die letzten N Einträge aus dem Feedback-Log (neueste zuerst).
 */
export function readFeedbackLog(workspaceDir, limit, agentId) {
  if (!agentId) return [];
  const logPath = getLogPath(workspaceDir);
  const entries = readJsonl(logPath).filter(entry => entry?.agentId === agentId);
  const reversed = entries.slice().reverse();
  if (limit > 0) return reversed.slice(0, limit);
  return reversed;
}

function averageComponents(entries) {
  if (entries.length === 0) return {};
  const keys = new Set();
  for (const e of entries) {
    if (e.scoreComponents && typeof e.scoreComponents === "object") {
      for (const k of Object.keys(e.scoreComponents)) keys.add(k);
    }
  }
  const result = {};
  for (const k of keys) {
    let sum = 0;
    let count = 0;
    for (const e of entries) {
      const val = e.scoreComponents?.[k];
      if (typeof val === "number") {
        sum += val;
        count++;
      }
    }
    result[k] = count > 0 ? sum / count : 0;
  }
  return result;
}

function buildTopList(entries, feedbackType, limit = 10) {
  const counts = new Map();
  for (const e of entries) {
    if (e.feedback === feedbackType) {
      counts.set(e.memoryId, (counts.get(e.memoryId) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .map(([memoryId, count]) => ({ memoryId, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

/**
 * Generiert einen Feedback-Report und persistiert ihn als JSON.
 */
export function generateFeedbackReport(workspaceDir, agentId) {
  const entries = readFeedbackLog(workspaceDir, 0, agentId).reverse();
  const positive = entries.filter((e) => e.feedback === "positive");
  const negative = entries.filter((e) => e.feedback === "negative");
  const neutral = entries.filter((e) => e.feedback === "neutral");

  let from = Infinity;
  let to = -Infinity;
  for (const { timestamp } of entries) {
    if (!Number.isFinite(timestamp)) continue;
    from = Math.min(from, timestamp);
    to = Math.max(to, timestamp);
  }
  const report = {
    ...(agentId ? { agentId } : {}),
    timeRange: Number.isFinite(from) ? { from, to } : { from: 0, to: 0 },
    generatedAt: Date.now(),
    totalEntries: entries.length,
    positiveCount: positive.length,
    negativeCount: negative.length,
    neutralCount: neutral.length,
    topPositive: buildTopList(entries, "positive", 10),
    topNegative: buildTopList(entries, "negative", 10),
    queriesWithBadRecall: negative.map((e) => ({
      query: e.query,
      memoryId: e.memoryId,
      timestamp: e.timestamp,
    })),
    averageScoreComponents: {
      positive: averageComponents(positive),
      negative: averageComponents(negative),
      neutral: averageComponents(neutral),
    },
  };

  // Persistieren
  if (!agentId) return report;
  const reportPath = getReportPath(workspaceDir);
  writeFileAtomicSync(reportPath, JSON.stringify(report, null, 2), { fsync: false }); // regenerable report

  return report;
}
