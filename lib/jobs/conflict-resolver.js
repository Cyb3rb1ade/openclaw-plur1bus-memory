/**
 * lib/jobs/conflict-resolver.js — Automatische Konflikt-Auflösung.
 *
 * Liest unaufgelöste Konflikte aus conflict-log.jsonl und versucht,
 * sie via LLM aufzulösen. Nur Konflikte älter als 7 Tage werden
 * berücksichtigt (reife Entscheidungsbasis).
 *
 * Sicherheitsgarantien:
 * - Ohne LLM/Embeddings: Konflikte werden als "uncertain" markiert, NIEMALS auto-applied.
 * - Alle Resolutionen werden als Proposal gespeichert; Apply nur via Safe Reconsolidation.
 * - Recommendation-Feld: "review_only" (schwache Evidenz) oder "apply_via_safe_reconsolidation" (starke Evidenz).
 * - Dieser Job läuft innerhalb der Daily Consolidation, die durch job-rate-limit.js auf 1×/Tag/Agent begrenzt ist.
 */

import { throwIfAborted } from "../abort.js";
import { validateMergedTextPreservesFacts } from "../memory-merge-safety.js";
import { appendConflictEvidence, readConflictEvidence, validConflictConfidence } from "./conflict-evidence.js";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { writeFileAtomicSync } from "../atomic-file.js";
import { readJsonl } from "../jsonl-utils.js";
import { describeError } from "../log-redact.js";
import { PRIVATE_FILE_MODE } from "../private-fs.js";
import {
  LLM_RESULT_CACHE_PURPOSES,
  withLlmCallContext,
  withLlmResultCacheContext,
} from "../llm-result-cache.js";
import {
  LLM_FAILURE_REASONS,
  safeWarnLlmFailure,
  withAbortableLlmTimeout,
} from "../llm-failure.js";


const MAX_LOG_SIZE_MB = 50;
const MAX_SUMMARY_ATTEMPTS = 5;

const DEFAULT_OPTS = {
  minAgeDays: 7,
  maxConflicts: 20,
  llmTimeoutMs: 30000,
  dryRun: false,
};

const EMPTY_CONFLICT_SUMMARY = Object.freeze({
  count: 0, oldestTimestamp: null, newestTimestamp: null, sizeBytes: 0, pendingCount: 0,
});

const MAX_TECHNICAL_ATTEMPTS = 3;
const HIGH_CONFIDENCE_THRESHOLD = 0.9;

// ─── Utilities ─────────────────────────────────────────────────────────────

const learningFile = (workspaceDir, name) => join(workspaceDir, ".adaptive-learning", name);
const conflictLogPath = (workspaceDir) => learningFile(workspaceDir, "conflict-log.jsonl");
const resolvedLogPath = (workspaceDir) => learningFile(workspaceDir, "conflict-resolved.jsonl");

/** Counts of the open conflicts, the only conflict file the prompt path reads. */
export const conflictSummaryPath = (workspaceDir) => learningFile(workspaceDir, "conflict-review-summary.json");

function readConflictLog(workspaceDir) {
  const path = conflictLogPath(workspaceDir);
  return readJsonl(path, {
    maxBytes: MAX_LOG_SIZE_MB * 1024 * 1024,
    onSkip: () => console.warn(`conflict-resolver: conflict-log.jsonl too large (> ${MAX_LOG_SIZE_MB}MB), skipping`),
  });
}

function readResolvedLog(workspaceDir) {
  const path = resolvedLogPath(workspaceDir);
  return readJsonl(path, {
    maxBytes: MAX_LOG_SIZE_MB * 1024 * 1024,
    onSkip: () => console.warn(`conflict-resolver: conflict-resolved.jsonl too large (> ${MAX_LOG_SIZE_MB}MB), skipping`),
  });
}

function extractKeywords(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\wäöüß\s]/g, " ")
    .split(/\s+/)
    .filter(w => w.length > 4);
}

function keywordOverlap(a, b) {
  const wordsA = new Set(extractKeywords(a));
  const wordsB = new Set(extractKeywords(b));
  let overlap = 0;
  for (const w of wordsA) if (wordsB.has(w)) overlap++;
  return overlap / Math.max(wordsA.size, wordsB.size);
}

function groupConflictsByTopic(conflicts) {
  const groups = [];
  for (const c of conflicts) {
    const text = `${c.newText || ""} ${c.existingText || ""}`;
    let placed = false;
    for (const group of groups) {
      const groupText = `${group[0].newText || ""} ${group[0].existingText || ""}`;
      if (keywordOverlap(text, groupText) >= 0.3) {
        group.push(c);
        placed = true;
        break;
      }
    }
    if (!placed) groups.push([c]);
  }
  return groups;
}

function parseConflictDecision(text) {
  let decision;
  try { decision = JSON.parse(text); } catch { return null; }
  if (!["keep_a", "keep_b", "merge", "uncertain"].includes(decision?.resolution)) return null;
  if (decision.resolution === "uncertain" && decision.confidence === undefined) decision.confidence = 0;
  if (!validConflictConfidence(decision.confidence)) return null;
  if (decision.resolution === "merge" && (typeof decision.mergedText !== "string" || !decision.mergedText.trim())) return null;
  return decision;
}

/**
 * Resolve one conflict with deterministic agent-scoped LLM settings.
 * @param {object} conflict
 * @param {object} llmCfg
 * @param {Function} callLlm
 * @param {number} timeoutMs
 * @param {object} logger
 * @param {string} agentId
 * @returns {Promise<object>}
 */
async function resolveConflictPair(conflict, llmCfg, callLlm, timeoutMs, logger, agentId, parentSignal) {
  const prompt = `Zwei Memory-Fragmente widersprechen sich. Analysiere und entscheide:

Fragment A (Agent ${conflict.existingAgentId || "?"}):
"${String(conflict.existingText || "")}"

Fragment B (Agent ${conflict.newAgentId || "?"}):
"${String(conflict.newText || "")}"

Antworte NUR mit diesem JSON:
{
  "resolution": "keep_a|keep_b|merge|uncertain",
  "confidence": 0.85,
  "reason": "kurze Begründung",
  "mergedText": "nur wenn resolution=merge"
}

Regeln:
- keep_a: Fragment A ist korrekter
- keep_b: Fragment B ist korrekter
- merge: Beide sind teilweise korrekt, vereinige sie
- uncertain: Nicht eindeutig entscheidbar
- confidence: 0.0–1.0, wie sicher bist du?
- mergedText muss ALLE Informationen aus beiden enthalten
- confidence >= 0.9 bedeutet "hohe Empfehlung", aber NICHT automatisches Anwenden
- Alle Resolutionen werden als Proposal gespeichert; Apply erfolgt nur via Safe Reconsolidation`;
  const callContext = llmCfg?.callContext || {};
  const signals = [parentSignal, callContext.signal].filter(Boolean);
  const callerSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  let operation;

  try {
    const request = withLlmResultCacheContext(
      { ...llmCfg, jsonMode: true, maxTokens: 600, temperature: 0 },
      agentId,
      LLM_RESULT_CACHE_PURPOSES.CONFLICT_RESOLUTION,
    );
    request.resultCacheContext.validateResult = text => parseConflictDecision(text) !== null;
    const result = await withAbortableLlmTimeout(
      (signal) => (operation = Promise.resolve(callLlm(
        [{ role: "user", content: prompt }],
        withLlmCallContext(
          request,
          callContext.agentId || (typeof callContext.runtimeLlm?.complete === "function" ? undefined : agentId),
          LLM_RESULT_CACHE_PURPOSES.CONFLICT_RESOLUTION,
          { runtimeLlm: callContext.runtimeLlm, signal },
        ),
      ))),
      {
        timeoutMs,
        signal: callerSignal,
        label: "conflict resolution",
      },
    );
    const parsed = parseConflictDecision(result);
    if (!parsed) {
      return {
        resolution: "uncertain",
        confidence: 0,
        reason: LLM_FAILURE_REASONS.INVALID_RESPONSE,
        technicalFailure: true,
      };
    }
    return { ...parsed, technicalFailure: false };
  } catch (err) {
    if (callerSignal?.aborted) {
      await operation?.catch(() => {});
      throwIfAborted(callerSignal);
    }
    const reason = safeWarnLlmFailure(logger, "conflict-resolver.llm", err);
    return { resolution: "uncertain", confidence: 0, reason, technicalFailure: true };
  }
}

function legacyInputKey(input) {
  return createHash("sha256").update(JSON.stringify([
    input.timestamp, input.existingMemoryId, input.newMemoryId, input.existingAgentId,
    input.newAgentId, input.existingText, input.newText,
  ])).digest("hex");
}

const conflictInputId = (record) => record.evidenceId || legacyInputKey(record);

/**
 * The one rule for where a logged conflict stands: "settled" once the resolver
 * recorded an outcome, "abandoned" after too many technical failures (it is not
 * tried again, but nobody judged it either), otherwise "open".
 * @param {string} workspaceDir
 * @returns {{attempts: Map<string, number>, stateOf: (record: object) => "open"|"settled"|"abandoned"}}
 */
function readConflictStates(workspaceDir) {
  const settled = new Set();
  const attempts = new Map();
  let contentKeys = false;
  for (const record of readResolvedLog(workspaceDir)) {
    if (record.inputId && Number.isInteger(record.failureAttempt) && record.failureAttempt > 0) {
      attempts.set(record.inputId, Math.max(attempts.get(record.inputId) || 0, record.failureAttempt));
    } else if (record.inputId) settled.add(record.inputId);
    else {
      const original = readConflictEvidence(workspaceDir, record)?.original;
      if (!original) continue;
      settled.add(legacyInputKey(original));
      contentKeys = true;
    }
  }
  const stateOf = (record) => {
    const inputId = conflictInputId(record);
    if (settled.has(inputId)) return "settled";
    // Private evidence written before input IDs were recorded has a content key.
    if (contentKeys && record.evidenceId) {
      const input = readConflictEvidence(workspaceDir, record);
      if (input && input.schemaVersion !== 2 && settled.has(legacyInputKey(input))) return "settled";
    }
    return (attempts.get(inputId) || 0) >= MAX_TECHNICAL_ATTEMPTS ? "abandoned" : "open";
  };
  return { attempts, stateOf };
}

/**
 * Count the conflicts nobody has judged yet. `sizeBytes` is their share of the
 * log; whatever a limit leaves unread counts as unjudged.
 * @param {string} workspaceDir
 * @param {{maxBytes?: number, maxLines?: number, budgetMs?: number}} [limits]
 * @returns {object|null} null without a conflict log
 */
export function summarizeOpenConflicts(workspaceDir, {
  maxBytes = MAX_LOG_SIZE_MB * 1024 * 1024, maxLines = Infinity, budgetMs = Infinity,
} = {}) {
  const start = performance.now();
  let fd;
  try {
    fd = openSync(conflictLogPath(workspaceDir), "r");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let size;
  let head;
  try {
    const stat = fstatSync(fd);
    // A folder has no size on Windows and would pass for an empty log.
    if (!stat.isFile()) throw Object.assign(new Error("the conflict log is no file"), { code: "EISDIR" });
    size = stat.size;
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    head = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
  } finally {
    closeSync(fd);
  }
  if (head.length < size) head = head.subarray(0, head.lastIndexOf(10) + 1);
  const lines = head.toString("utf8").split("\n").filter((line) => line.trim());
  const { stateOf } = readConflictStates(workspaceDir);
  const summary = { ...EMPTY_CONFLICT_SUMMARY, sizeBytes: size, lastUpdatedAt: new Date().toISOString() };
  for (let i = 0; i < Math.min(lines.length, maxLines); i++) {
    if (performance.now() - start > budgetMs) break;
    const lineBytes = Buffer.byteLength(lines[i]) + 1;
    try {
      const record = JSON.parse(lines[i]);
      if (stateOf(record) === "settled") {
        summary.sizeBytes -= lineBytes;
        continue;
      }
      summary.count++;
      const ts = record.timestamp ? new Date(record.timestamp).getTime() : null;
      if (ts) {
        summary.oldestTimestamp = Math.min(summary.oldestTimestamp ?? ts, ts);
        summary.newestTimestamp = Math.max(summary.newestTimestamp ?? ts, ts);
      }
      if (record.pending || record.status === "pending") summary.pendingCount++;
    } catch {
      summary.sizeBytes -= lineBytes;
      console.warn("[conflict-summary] malformed line:", { lineLength: lines[i].length, lineIndex: i });
    }
  }
  summary.sizeBytes = Math.max(0, summary.sizeBytes);
  return summary;
}

function conflictFilesStamp(workspaceDir) {
  return [conflictLogPath(workspaceDir), resolvedLogPath(workspaceDir)].map((path) => {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : "-";
  }).join("|");
}

/**
 * Rebuild the summary from the conflict log and the recorded outcomes. Another
 * process may append and refresh between this read and this write, so the files
 * are compared again after the write.
 * @param {string} workspaceDir
 * @param {{warn: Function}} [logger]
 */
export function refreshConflictSummary(workspaceDir, logger = console) {
  try {
    const path = conflictSummaryPath(workspaceDir);
    for (let attempt = 0; attempt < MAX_SUMMARY_ATTEMPTS; attempt++) {
      const stamp = conflictFilesStamp(workspaceDir);
      const summary = summarizeOpenConflicts(workspaceDir)
        ?? (existsSync(path) ? { ...EMPTY_CONFLICT_SUMMARY, lastUpdatedAt: new Date().toISOString() } : null);
      if (!summary) return;
      writeFileAtomicSync(path, JSON.stringify(summary) + "\n", { mode: PRIVATE_FILE_MODE });
      if (conflictFilesStamp(workspaceDir) === stamp) return;
    }
  } catch (error) {
    logger.warn(`[conflict-summary] write failed: ${describeError(error)}`);
  }
}

function appendResolvedLog(workspaceDir, entry) {
  const { resolution, confidence, recommendation, resolvedAt, reason } = entry;
  const { newMemoryId, existingMemoryId } = entry.original;
  appendConflictEvidence(workspaceDir, "conflict-resolved.jsonl", entry, {
    inputId: entry.inputId, original: { newMemoryId, existingMemoryId }, resolution, confidence, recommendation, resolvedAt,
    ...(entry.failureAttempt ? { failureAttempt: entry.failureAttempt } : {}),
    ...(Object.values(LLM_FAILURE_REASONS).includes(reason) ? { reason } : {}),
  });
}

// ─── Hauptfunktion ─────────────────────────────────────────────────────────

/**
 * Propose deterministic LLM resolutions for one agent's eligible conflicts.
 * @param {object} [opts]
 * @param {string} [opts.agentId]
 * @returns {Promise<object>}
 */
export async function runConflictResolver(opts = {}) {
  const mergedOpts = { ...DEFAULT_OPTS, ...opts };
  const {
    workspaceDir,
    llmCfg,
    callLlm,
    minAgeDays,
    maxConflicts,
    llmTimeoutMs,
    dryRun,
    agentId,
    logger = { info: () => {}, warn: () => {} },
  } = mergedOpts;

  const checkCancelled = () => {
    throwIfAborted(opts.signal);
    throwIfAborted(llmCfg?.callContext?.signal);
  };
  checkCancelled();
  const startTime = Date.now();

  if (!workspaceDir) {
    return { resolved: 0, note: "workspaceDir missing", durationMs: 0 };
  }

  const allConflicts = readConflictLog(workspaceDir);
  if (allConflicts.length === 0) {
    return { resolved: 0, scanned: 0, note: "no_conflicts", durationMs: 0 };
  }

  const { attempts, stateOf } = readConflictStates(workspaceDir);
  const selected = new Set();

  const cutoff = Date.now() - minAgeDays * 86400000;
  const eligible = [];
  let missingEvidence = 0;
  for (const record of allConflicts) {
    if (eligible.length >= maxConflicts) break;
    if (!record.timestamp || !(new Date(record.timestamp).getTime() <= cutoff)) continue;
    const inputId = conflictInputId(record);
    if (selected.has(inputId) || stateOf(record) !== "open") continue;
    const input = readConflictEvidence(workspaceDir, record);
    if (!input) {
      missingEvidence++;
      continue;
    }
    selected.add(inputId);
    eligible.push({ ...input, inputId });
  }

  if (eligible.length === 0) {
    return { resolved: 0, scanned: allConflicts.length, missingEvidence, note: "no_eligible_conflicts", durationMs: 0 };
  }

  logger.info?.(`conflict-resolver: ${eligible.length} eligible conflicts (of ${allConflicts.length})`);

  const groups = groupConflictsByTopic(eligible);
  let resolved = 0;
  let proposed = 0;
  let uncertain = 0;
  let errors = 0;

  for (const group of groups) {
    for (const conflict of group) {
      checkCancelled();
      if (!llmCfg || !callLlm) {
        uncertain++;
        continue;
      }

      const decision = await resolveConflictPair(conflict, llmCfg, callLlm, llmTimeoutMs, logger, agentId, opts.signal);
      checkCancelled();
      const complete = conflict.schemaVersion === 2 || ![conflict.existingText, conflict.newText].some(text => text?.length === 200);
      const highConfidence = complete && decision.confidence >= HIGH_CONFIDENCE_THRESHOLD && decision.resolution !== "uncertain"
        && (decision.resolution !== "merge" || validateMergedTextPreservesFacts(conflict.existingText, conflict.newText, decision.mergedText));

      const resolvedEntry = {
        inputId: conflict.inputId,
        ...(decision.technicalFailure ? { failureAttempt: (attempts.get(conflict.inputId) || 0) + 1 } : {}),
        original: conflict,
        fullInput: complete,
        resolution: decision.resolution,
        confidence: decision.confidence,
        reason: decision.reason,
        recommendation: highConfidence ? "apply_via_safe_reconsolidation" : "review_only",
        mergedText: decision.mergedText || undefined,
        resolvedAt: new Date().toISOString(),
        dryRun,
      };

      if (decision.technicalFailure) {
        errors++;
      } else if (decision.resolution === "uncertain") {
        uncertain++;
      } else if (highConfidence) {
        resolved++;
      } else {
        proposed++;
      }

      if (!dryRun) {
        checkCancelled();
        appendResolvedLog(workspaceDir, resolvedEntry);
      }
    }
  }

  logger.info?.(`conflict-resolver: ${resolved} resolved, ${proposed} proposed, ${uncertain} uncertain, ${errors} errors`);

  return {
    resolved,
    proposed,
    uncertain,
    scanned: eligible.length,
    missingEvidence,
    groups: groups.length,
    dryRun,
    durationMs: Date.now() - startTime,
    errors,
  };
}
