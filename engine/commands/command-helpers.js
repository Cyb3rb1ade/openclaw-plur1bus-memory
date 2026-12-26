/**
 * engine/commands/command-helpers.js — command helpers: maintenance nudges, JSON/skill formatting, the direct-cron guard, the Neo/conflict-summary helpers and the pending-confirmation store.
 *
 * Moved verbatim from index.js (engine extraction, step 9 part 1); index.js
 * imports what the host registration still uses and re-exports the public names.
 */

import { existsSync, readFileSync } from "node:fs";
import { isGuardedDirectFeatureCronMessage } from "../../lib/feature-cron-specs.js";
import { codeBlock, t } from "../../lib/i18n.js";
import { describeError } from "../../lib/log-redact.js";
import { safeUuid } from "../../lib/sql-safety.js";
import { validateConfirmation } from "../../lib/security.js";
import { findLatestNeoRecord, latestById } from "../../lib/neo-arch.js";
import { appendConflictEvidence } from "../../lib/jobs/conflict-evidence.js";
import { conflictSummaryPath, refreshConflictSummary, summarizeOpenConflicts } from "../../lib/jobs/conflict-resolver.js";
import { buildSkillMiningPartition, isSkillMemoryInPartition } from "../../lib/jobs/skill-miner/evidence-aggregator.js";
import { applyEpistemicStatusToLanceDb } from "../store/memory-db.js";
import { readKnowledgePending } from "../knowledge/knowledge-pending.js";

// categorizeMemory kommt jetzt aus lib/categorize.js

/**
 * Baut die Wartungs-Nudges (Knowledge-Update + Conflict-Review) für die
 * before_prompt_build-Hooks. Geteilt zwischen auto-recall on/off (#9 Dedup),
 * lokalisiert via i18n (#11), und liest conflict-log.jsonl nur EINMAL (#2).
 *
 * @returns {{knowledgeNudge: string, conflictNudge: string}}
 */
function buildMaintenanceNudges({ workspaceDir, schicht15Enabled, lang = "en", tone = "default", logger } = {}) {
  let knowledgeNudge = "";
  let conflictNudge = "";
  if (!workspaceDir) return { knowledgeNudge, conflictNudge };

  // Knowledge-update reminder
  if (schicht15Enabled) {
    try {
      const pending = readKnowledgePending(workspaceDir);
      if ((pending.pendingCount || 0) >= 3) {
        const daysSince = pending.lastUpdateAt
          ? Math.floor((Date.now() - new Date(pending.lastUpdateAt).getTime()) / 86400000)
          : null;
        const staleNote = daysSince !== null && daysSince >= 7
          ? t("nudge.knowledge_stale", { lang, tone, vars: { days: daysSince } })
          : "";
        const body = t("nudge.knowledge_pending", { lang, tone, vars: { count: pending.pendingCount, stale: staleNote } });
        knowledgeNudge = `\n<knowledge-update-reminder>\n${body}\n</knowledge-update-reminder>`;
      }
    } catch (e) {
      logger?.debug?.(`maintenance-nudge: knowledge pending read failed: ${describeError(e)}`);
    }
  }

  // Conflict-log reminder — P0-4: nur noch Summary lesen, kein Log-Scan im Prompt-Pfad.
  try {
    let summary = readConflictSummary(workspaceDir);
    if (!summary) {
      // Fallback: einmalig lazy rebuild mit Budget/Timeout, wenn Summary fehlt.
      summary = buildConflictSummaryFromLog(workspaceDir);
    }
    if (summary) {
      const sizeKb = Math.round((summary.sizeBytes || 0) / 1024);
      const lineCount = summary.count || 0;
      const oldestTimestamp = summary.oldestTimestamp || null;
      let showNudge = (summary.sizeBytes || 0) > 1_048_576;
      if (!showNudge && oldestTimestamp && Date.now() - oldestTimestamp > 30 * 86_400_000) {
        showNudge = true;
      }
      if (showNudge && lineCount > 0) {
        const body = t("nudge.conflict_review", { lang, tone, vars: { count: lineCount, sizeKb } });
        conflictNudge = `\n<conflict-review-reminder>\n${body}\n</conflict-review-reminder>`;
      }
    }
  } catch (e) {
    logger?.debug?.(`maintenance-nudge: conflict summary read failed: ${describeError(e)}`);
  }

  return { knowledgeNudge, conflictNudge };
}

function formatJsonCommandResult(value) {
  return { text: JSON.stringify(value, null, 2) };
}

/** Records with stored text for a human: fenced, or the chat client drops Markdown characters from it. */
function formatStoredJson(value) {
  return { text: codeBlock(JSON.stringify(value, null, 2)) };
}

function finiteSkillMetric(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : 0;
}

/**
 * Evidence reader and trust writer for a skill activation. The proposal's
 * partition decides the store: evidence of a workspace or user proposal lives
 * in the shared pool, everything else in the agent's own table. Older shared
 * proposals can still point at rows of the agent's table, so that is the
 * fallback. The status goes to the table the record was read from.
 *
 * @param {{pool: object, sharedMemoryPool: object, logger: object, agentId: string, memoryCtx: object, actor: string, actorTier: string, workspaceDir: string, reason: string}} options
 * @returns {{loadEvidenceRecord: (memoryId: string, aclBindings?: object) => Promise<object|null>, isEvidenceGone: (memoryId: string) => boolean, applyEpistemicStatus: (memoryId: string, nextStatus: string, record?: object) => Promise<{ok: boolean, reason?: string}>}}
 */
function createSkillEvidenceAccess({ pool, sharedMemoryPool, logger, agentId, memoryCtx, actor, actorTier, workspaceDir, reason }) {
  const sharedScopes = new Map();
  // IDs that every store the proposal can point at answered with "no such row".
  const gone = new Set();
  const readShared = async (memoryId, aclBindings) => {
    let partition;
    try {
      partition = buildSkillMiningPartition(aclBindings, memoryCtx);
    } catch (error) {
      // This request may not use the partition; only the agent's own table is left.
      logger.debug?.(`memory-lancedb-namespaced: shared evidence not readable for ${String(memoryId)}: ${describeError(error)}`);
      return { unknown: true };
    }
    const read = async (db) => (db ? { record: await db.getById(memoryId) } : { unknown: true });
    const { record, unknown } = partition.scope === "workspace"
      ? await sharedMemoryPool.withWorkspaceReadDb(memoryCtx, read)
      : await sharedMemoryPool.withUserReadDb(memoryCtx, read);
    if (record && isSkillMemoryInPartition(record, memoryCtx, partition)) return { record };
    return { unknown: unknown === true || Boolean(record) };
  };
  return {
    loadEvidenceRecord: async (memoryId, aclBindings = null) => {
      sharedScopes.delete(memoryId);
      gone.delete(memoryId);
      try {
        let unknown = false;
        if (aclBindings?.scope === "workspace" || aclBindings?.scope === "user") {
          const shared = await readShared(memoryId, aclBindings);
          if (shared.record) {
            sharedScopes.set(memoryId, aclBindings.scope);
            return shared.record;
          }
          unknown = shared.unknown;
        }
        const own = await pool.withDb(agentId, (db) => db.getById(memoryId));
        if (!own && !unknown) gone.add(memoryId);
        return own;
      } catch (error) {
        // null is indistinguishable from "no evidence exists", so record
        // that this was a failed read instead.
        logger.warn(`memory-lancedb-namespaced: evidence record unreadable for ${String(memoryId)}: ${describeError(error)}`);
        return null;
      }
    },
    isEvidenceGone: (memoryId) => gone.has(memoryId),
    applyEpistemicStatus: async (memoryId, nextStatus, record) => {
      const apply = (db) => (db ? applyEpistemicStatusToLanceDb(db, memoryId, nextStatus, {
        expectedStatus: record?.epistemicStatus ?? "",
        ctx: memoryCtx,
        actor,
        actorTier,
        authorized: false,
        workspaceDir,
        reason,
      }) : { ok: false, reason: "shared_store_unavailable" });
      const scope = sharedScopes.get(memoryId);
      if (scope === "workspace") return sharedMemoryPool.withWorkspaceDb(memoryCtx, apply);
      if (scope === "user") return sharedMemoryPool.withUserDb(memoryCtx, apply);
      return pool.withWriteDb(agentId, apply);
    },
  };
}

function aggregateSkillMinerRuns(skillRuns, agent) {
  const successfulRuns = skillRuns.filter((run) => run.result && !run.failed);
  const failedRuns = skillRuns.filter((run) => run.failed === true);
  const reports = successfulRuns.map((run) => run.result);
  const aclBindings = skillRuns.length === 1 && successfulRuns.length === 1
    ? reports[0].aclBindings || null
    : null;
  // A partition that was skipped did no work: next to a failed one the run
  // produced nothing and must not pass as skipped.
  const nothingRan = reports.every((report) => report.skipped === true);
  const allSkipped = nothingRan && reports.length > 0 && failedRuns.length === 0;
  const allFailed = nothingRan && failedRuns.length > 0;

  return {
    timestamp: new Date().toISOString(),
    agent,
    ...((allSkipped || allFailed)
      ? { skipped: true, reason: allFailed ? "all_partitions_failed" : "all_partitions_skipped" }
      : {}),
    partialFailure: failedRuns.length > 0,
    failedPartitions: failedRuns.map((run) => run.scope),
    scanned: reports.reduce((total, report) => total + finiteSkillMetric(report.scanned), 0),
    proposalsCreated: reports.reduce((total, report) => total + finiteSkillMetric(report.proposalsCreated), 0),
    skippedLowEvidence: reports.reduce((total, report) => total + finiteSkillMetric(report.skippedLowEvidence), 0),
    skippedLowConfidence: reports.reduce((total, report) => total + finiteSkillMetric(report.skippedLowConfidence), 0),
    extractionFailures: reports.reduce((total, report) => total + finiteSkillMetric(report.extractionFailures), 0),
    llmCalls: reports.reduce((total, report) => total + finiteSkillMetric(report.llmCalls), 0),
    extractionBudgetExhausted: reports.some((report) => report.extractionBudgetExhausted === true),
    skippedKnownCluster: reports.reduce((total, report) => total + finiteSkillMetric(report.skippedKnownCluster), 0),
    autoApplied: reports.reduce((total, report) => total + finiteSkillMetric(report.autoApplied), 0),
    autoApplyFailed: reports.reduce((total, report) => total + finiteSkillMetric(report.autoApplyFailed), 0),
    autoApplySkippedReview: reports.reduce((total, report) => total + finiteSkillMetric(report.autoApplySkippedReview), 0),
    skippedDuplicate: reports.reduce((total, report) => total + finiteSkillMetric(report.skippedDuplicate), 0),
    pushMessages: reports.flatMap((report) => Array.isArray(report.pushMessages) ? report.pushMessages : []),
    dryRun: reports.length > 0 && reports.every((report) => report.dryRun === true),
    aclBindings,
  };
}

function formatKnownValidityLabel(entry) {
  const validFrom = Number(entry?.validFrom ?? 0);
  const validUntil = Number(entry?.validUntil ?? 0);
  const fromLabel = Number.isFinite(validFrom) && validFrom > 0
    ? new Date(validFrom).toISOString()
    : "unknown";
  const untilLabel = Number.isFinite(validUntil) && validUntil > 0
    ? new Date(validUntil).toISOString()
    : "open";
  return validFrom > 0 || validUntil > 0
    ? `, valid: [${fromLabel}, ${untilLabel})`
    : "";
}

/**
 * Claim known PLUR1BUS feature-cron turns before OpenClaw can admit them to
 * the outer model when the direct dispatcher was unavailable at registration.
 *
 * @param {object} event
 * @param {object} context
 * @param {{hostReady?: boolean}} [options]
 * @returns {{handled: true, reply: {text: string}}|undefined}
 */
function guardUnsafeDirectCronTurn(event, context, { hostReady } = {}) {
  if (
    hostReady !== false
    || context?.trigger !== "cron"
    || !isGuardedDirectFeatureCronMessage(event?.cleanedBody)
  ) {
    return undefined;
  }
  return { handled: true, reply: { text: "NO_REPLY" } };
}

function findNeoRecord(store, id, requester = {}) {
  return findLatestNeoRecord(store, id, requester);
}

function summarizeNeoStore(store, requester = {}) {
  // Only health metadata. The hook file can contain complete conversation turns.
  const hooks = {};
  const state = store.readHooks();
  for (const name of ["agent_end", "before_prompt_build"]) {
    if (state[name]) hooks[name] = { count: state[name].count, lastFiredAt: state[name].lastFiredAt };
  }
  return {
    turns: store.readTurns(10_000, requester).length,
    // A status change appends a revision with the same id.
    candidates: latestById(store.readCandidates(10_000, requester)).length,
    behaviorCards: latestById(store.readBehaviorCards(10_000, requester)).length,
    hooks,
  };
}

function textSuggestsGroupOrigin(text) {
  if (!text || typeof text !== "string") return false;
  return (
    /"is_group_chat"\s*:\s*true/.test(text) ||
    /"group_subject"\s*:/.test(text) ||
    /"group_channel"\s*:/.test(text) ||
    /Guild #/i.test(text) ||
    /\[Discord Guild /i.test(text)
  );
}

function readConflictSummary(workspaceDir) {
  try {
    const path = conflictSummaryPath(workspaceDir);
    if (!existsSync(path)) return null;
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (data && typeof data.count === "number") return data;
  } catch (e) {
    console.warn("[conflict-summary] read failed:", describeError(e));
  }
  return null;
}

/** Bounded, because the prompt path falls back to it while the summary is missing. */
function buildConflictSummaryFromLog(workspaceDir, { maxLines = 1000, budgetMs = 50 } = {}) {
  return summarizeOpenConflicts(workspaceDir, { maxBytes: 1024 * 1024, maxLines, budgetMs });
}

function appendConflictLog(workspaceDir, entry) {
  try {
    const { timestamp, newMemoryId, existingMemoryId, newAgentId, existingAgentId, score } = entry;
    appendConflictEvidence(workspaceDir, "conflict-log.jsonl", entry, {
      timestamp, newMemoryId, existingMemoryId, newAgentId, existingAgentId, score,
      pending: Number(Boolean(entry.pending || entry.status === "pending")),
    });
    refreshConflictSummary(workspaceDir);
  } catch (e) {
    console.warn("[conflict-log] write failed:", describeError(e));
  }
}

// ============================================================================
// Plugin Definition
// ============================================================================

/**
 * Parse a text confirmation command without accepting shortened nonce prefixes.
 * @param {unknown} args Raw command arguments.
 * @returns {{requested: boolean, nonce: string, error?: string}} Parsed confirmation intent.
 */
export function parseConfirmationCommand(args) {
  const input = String(args || "").trim();
  if (!/^confirm(?:\s|:|$)/i.test(input)) {
    return { requested: false, nonce: "" };
  }
  const match = input.match(/^confirm(?:\s+|:)([0-9a-fA-F-]+)$/i);
  if (!match) return { requested: true, nonce: "", error: "invalid_format" };
  try {
    return { requested: true, nonce: safeUuid(match[1]) };
  } catch {
    return { requested: true, nonce: "", error: "invalid_format" };
  }
}

const WORKSPACE_REPLIES = {
  __proto__: null,
  workspace_unavailable: "plur1bus.workspace_unavailable",
  workspace_disabled: "plur1bus.workspace_disabled",
  migration_switching: "plur1bus.migration_switching",
};

/**
 * Chat reply for a command whose workspace cannot be used now (its directory cannot be reached, it is
 * disabled, or a re-embedding switches generations), or null for any other error.
 * @param {unknown} error Caught error.
 * @param {{lang?: string, tone?: string}} locale Reply locale.
 * @returns {{text: string}|null}
 */
export function workspaceUnavailableReply(error, locale) {
  const key = WORKSPACE_REPLIES[error?.code];
  return key ? { text: t(key, locale) } : null;
}

/**
 * Resolve the exact explicit identity tuple used for confirmation creation and completion.
 * @param {object} memoryCtx Canonical Task 1 memory request context.
 * @returns {{userId: string|undefined, chatId: string}} Confirmation identity binding.
 */
export function resolveConfirmationIdentity(memoryCtx) {
  const confirmationChatId = memoryCtx?.conversationPrincipal || memoryCtx?.chatId || "";
  if (!confirmationChatId) throw new Error("memory confirmation requires a verified conversation");
  return {
    userId: memoryCtx?.userId,
    chatId: confirmationChatId,
  };
}

const MAX_PENDING_CONFIRMATIONS = 1024;

/**
 * Remove one pending confirmation and its matching nonce index atomically.
 * @param {Map<string, object>} confirmationStore Pending confirmation records.
 * @param {Map<string, string>} confirmationIndex Exact nonce-to-record-key index.
 * @param {string} key Confirmation record key.
 * @param {object} [pending] Confirmation record when already read.
 */
function deletePendingConfirmation(confirmationStore, confirmationIndex, key, pending = confirmationStore.get(key)) {
  confirmationStore.delete(key);
  const nonce = pending?.nonce;
  if (nonce && confirmationIndex.get(nonce) === key) confirmationIndex.delete(nonce);
}

/**
 * Remove expired confirmation records before insertion or lookup.
 * @param {Map<string, object>} confirmationStore Pending confirmation records.
 * @param {Map<string, string>} confirmationIndex Exact nonce-to-record-key index.
 * @returns {Set<string>} Nonces removed because they had expired.
 */
function sweepExpiredPendingConfirmations(confirmationStore, confirmationIndex) {
  const expiredNonces = new Set();
  const now = Date.now();
  for (const [key, pending] of confirmationStore) {
    if (Number(pending?.expiresAt) <= now) {
      if (pending?.nonce) expiredNonces.add(pending.nonce);
      deletePendingConfirmation(confirmationStore, confirmationIndex, key, pending);
    }
  }
  return expiredNonces;
}

/**
 * Store a pending confirmation under its exact nonce and nonce+target keys.
 * @param {Map<string, object>} confirmationStore Pending confirmation records.
 * @param {Map<string, string>} confirmationIndex Exact nonce-to-record-key index.
 * @param {object} pending Confirmation returned by createConfirmation().
 * @returns {object} The stored confirmation.
 */
export function rememberPendingConfirmation(confirmationStore, confirmationIndex, pending) {
  const nonce = safeUuid(pending?.nonce);
  const targetId = safeUuid(pending?.targetId);
  const key = `${nonce}:${targetId}`;
  sweepExpiredPendingConfirmations(confirmationStore, confirmationIndex);
  const previousKey = confirmationIndex.get(nonce);
  if (previousKey && previousKey !== key) {
    deletePendingConfirmation(confirmationStore, confirmationIndex, previousKey);
  }
  while (confirmationStore.size >= MAX_PENDING_CONFIRMATIONS) {
    const oldest = confirmationStore.entries().next().value;
    if (!oldest) break;
    deletePendingConfirmation(confirmationStore, confirmationIndex, oldest[0], oldest[1]);
  }
  confirmationStore.set(key, pending);
  confirmationIndex.set(nonce, key);
  return pending;
}

/**
 * Redeem one exact pending confirmation without scanning or consuming mismatches.
 * @param {object} options Completion inputs.
 * @param {Map<string, object>} options.confirmationStore Pending confirmation records.
 * @param {Map<string, string>} options.confirmationIndex Exact nonce-to-record-key index.
 * @param {string} options.expectedCommand Required command name.
 * @param {object} options.memoryCtx Canonical Task 1 memory request context.
 * @param {string} options.nonce Complete canonical UUID nonce.
 * @returns {{pending?: object, error?: string}} Completion result.
 */
export function completePendingConfirmation({
  confirmationStore,
  confirmationIndex,
  expectedCommand,
  memoryCtx,
  nonce,
}) {
  try {
    safeUuid(nonce);
  } catch {
    return { error: "invalid_format" };
  }
  const expiredNonces = sweepExpiredPendingConfirmations(confirmationStore, confirmationIndex);
  if (expiredNonces.has(nonce)) return { error: "security.expired" };
  const key = confirmationIndex.get(nonce);
  if (!key) return { error: "not_found_or_expired" };
  const pending = confirmationStore.get(key);
  if (
    !pending
    || pending.nonce !== nonce
    || pending.command !== expectedCommand
    || key !== `${nonce}:${pending.targetId}`
  ) {
    return { error: "not_found_or_expired" };
  }
  const result = validateConfirmation(
    pending.callbackData,
    confirmationStore,
    resolveConfirmationIdentity(memoryCtx),
  );
  if (!result.valid) {
    if (!confirmationStore.has(key)) confirmationIndex.delete(nonce);
    return { error: result.reason || "invalid" };
  }
  deletePendingConfirmation(confirmationStore, confirmationIndex, key, pending);
  return { pending };
}

export { buildMaintenanceNudges, formatJsonCommandResult, formatStoredJson, aggregateSkillMinerRuns, createSkillEvidenceAccess, formatKnownValidityLabel, guardUnsafeDirectCronTurn, findNeoRecord, summarizeNeoStore, textSuggestsGroupOrigin, buildConflictSummaryFromLog, appendConflictLog };
